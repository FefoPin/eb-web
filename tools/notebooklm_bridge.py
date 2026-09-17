#!/usr/bin/env python3
"""Persistent local HTTP bridge exposing NotebookLM chat.ask() to Node.

Keeps ONE warm NotebookLMClient session for the lifetime of the process
(opened once at startup, never per-request) and answers a single route,
POST /v1/ask, consumed by tools/knowledge_vault.js's tryNotebookLmFallback()
when the local lexical search comes up weak. See workflows/notebooklm_sync.md
section 7 for the full design rationale.

Hand-rolled asyncio HTTP (no aiohttp dependency) -- the surface is one route
and one health check, not worth a framework, and keeps the single event loop
that owns NotebookLMClient also serving requests (notebooklm-py's client is
asyncio-native, not documented as thread-safe).
"""

import asyncio
import json
import os
import sys
import traceback
from pathlib import Path

from notebooklm import NotebookLMClient
from notebooklm.exceptions import NotebookLMError

# Allowlist of projects permitted to be queryed via NotebookLM fallback.
ALLOWED_PROJECTS = {"discovery-agent", "treinos", "even g2", "segundo cérebro", "segundo cerebro", "administrativo", "checkout", "atlas", "chatgpt_processed", "pessoal"}

HOST = "127.0.0.1"
PORT = int(os.environ.get("G2_NOTEBOOKLM_BRIDGE_PORT", "4810").strip() or "4810")
AUTH_TIMEOUT_SECONDS = float(os.environ.get("G2_NOTEBOOKLM_AUTH_TIMEOUT_SECONDS", "120").strip() or "120")


def vault_path() -> Path:
    configured = os.environ.get("G2_KNOWLEDGE_VAULT", "").strip()
    if configured:
        return Path(configured)
    state = Path.home() / ".openclaw" / "even-knowledge-vault-path.txt"
    if state.exists():
        return Path(state.read_text(encoding="utf-8-sig").strip())
    return Path.home() / "Documents" / "EvenKnowledgeVault"


def state_file_path() -> Path:
    return vault_path() / "99_Config" / "notebooklm-sync-state.json"


def load_notebook_id(project: str):
    """Re-read the state file per call (small JSON, cheap) so a project
    synced after the bridge started becomes queryable without a restart."""
    path = state_file_path()
    if not path.exists():
        return None
    try:
        state = json.loads(path.read_text(encoding="utf-8"))
    except (json.JSONDecodeError, OSError):
        return None
    notebooks = state.get("notebooks", {})
    # Case-insensitive lookup
    for key, entry in notebooks.items():
        if key.lower() == project.lower():
            return entry.get("notebook_id")
    return None


class BridgeState:
    def __init__(self):
        self.client = None
        self.cm = None
        self.ready = False
        self.start_error = None


state = BridgeState()


async def handle_ask(body: dict) -> tuple:
    project = str(body.get("project") or "").strip()
    question = str(body.get("question") or "").strip()
    if not project or not question:
        return 400, {"ok": False, "reason": "bad_request"}

    if project.lower() not in ALLOWED_PROJECTS:
        print(f"[notebooklm_bridge] refused project not in allowlist: {project!r}", file=sys.stderr, flush=True)
        return 403, {"ok": False, "reason": "excluded_project"}

    if not state.ready or state.client is None:
        return 503, {"ok": False, "reason": "not_ready"}

    notebook_id = load_notebook_id(project)
    if not notebook_id:
        return 200, {"ok": False, "reason": "no_notebook", "project": project}

    try:
        result = await state.client.chat.ask(notebook_id, question)
    except NotebookLMError as error:
        print(f"[notebooklm_bridge] notebooklm_error for {project!r}: {error}", file=sys.stderr, flush=True)
        return 502, {"ok": False, "reason": "notebooklm_error", "detail": str(error)[:200]}
    except Exception as error:  # noqa: BLE001 -- any transport/auth surprise degrades the same way
        print(f"[notebooklm_bridge] unexpected error for {project!r}: {error}", file=sys.stderr, flush=True)
        return 502, {"ok": False, "reason": "notebooklm_error", "detail": str(error)[:200]}

    answer = (result.answer or "").strip()
    if not answer:
        return 200, {"ok": False, "reason": "empty_answer"}
    return 200, {
        "ok": True,
        "answer": answer,
        "citations": len(result.references or []),
        "notebook_id": notebook_id,
    }


async def handle_health(_body: dict) -> tuple:
    body = {"ok": True, "ready": state.ready}
    if state.start_error:
        body["reason"] = "auth_failed"
        body["error"] = str(state.start_error)[:300]
    return 200, body


ROUTES = {
    ("POST", "/v1/ask"): handle_ask,
    ("GET", "/health"): handle_health,
}


async def read_request(reader: asyncio.StreamReader):
    request_line = await reader.readline()
    if not request_line:
        return None
    try:
        method, path, _version = request_line.decode("latin-1").strip().split(" ", 2)
    except ValueError:
        return None

    headers = {}
    while True:
        line = await reader.readline()
        if line in (b"\r\n", b"\n", b""):
            break
        key, _, value = line.decode("latin-1").partition(":")
        headers[key.strip().lower()] = value.strip()

    body = b""
    length = int(headers.get("content-length", "0") or "0")
    if length:
        body = await reader.readexactly(length)
    return method, path, headers, body


async def handle_client(reader: asyncio.StreamReader, writer: asyncio.StreamWriter):
    try:
        parsed = await read_request(reader)
        if parsed is None:
            return
        method, path, _headers, raw_body = parsed
        try:
            payload = json.loads(raw_body.decode("utf-8")) if raw_body else {}
        except (json.JSONDecodeError, UnicodeDecodeError):
            payload = None

        handler = ROUTES.get((method, path))
        if handler is None:
            status, data = 404, {"ok": False, "reason": "not_found"}
        elif payload is None:
            status, data = 400, {"ok": False, "reason": "bad_request"}
        else:
            status, data = await handler(payload)

        body_bytes = json.dumps(data, ensure_ascii=False).encode("utf-8")
        response = (
            f"HTTP/1.1 {status} X\r\n"
            f"Content-Type: application/json\r\n"
            f"Content-Length: {len(body_bytes)}\r\n"
            f"Connection: close\r\n\r\n"
        ).encode("latin-1") + body_bytes
        writer.write(response)
        await writer.drain()
    except (ConnectionResetError, asyncio.IncompleteReadError):
        pass
    finally:
        writer.close()


async def warm_up():
    try:
        # Default path matches notebooklm-py's own convention
        # (~/.notebooklm/profiles/default/storage_state.json), captured once
        # via the interactive `notebooklm login` flow on a machine with a
        # real browser. On the GCP VM there is no browser and no login flow
        # -- the same file is provisioned ahead of time from Secret Manager
        # (see deploy/gcp/bootstrap.sh) and pointed at via this override so
        # the deployed bridge never needs Playwright at all.
        storage_path = os.environ.get("G2_NOTEBOOKLM_STORAGE_STATE_PATH", "").strip()
        cm = NotebookLMClient.from_storage(path=storage_path or None, timeout=AUTH_TIMEOUT_SECONDS)
        state.client = await cm.__aenter__()
        state.cm = cm
        state.ready = True
        print("[notebooklm_bridge] NotebookLM session warm and ready.", file=sys.stderr, flush=True)
    except Exception as error:  # noqa: BLE001 -- log loudly, keep serving 503s, never crash-loop
        detail = f"{type(error).__name__}: {error!r}"
        state.start_error = detail
        print(f"[notebooklm_bridge] startup auth failed, serving 503 until fixed: {detail}", file=sys.stderr, flush=True)
        print(traceback.format_exc(limit=8), file=sys.stderr, flush=True)


async def main():
    asyncio.create_task(warm_up())
    server = await asyncio.start_server(handle_client, HOST, PORT)
    print(f"[notebooklm_bridge] listening on http://{HOST}:{PORT}", file=sys.stderr, flush=True)
    try:
        async with server:
            await server.serve_forever()
    finally:
        if state.cm is not None:
            try:
                await state.cm.__aexit__(None, None, None)
            except Exception:  # noqa: BLE001 -- best-effort cleanup on shutdown
                pass


if __name__ == "__main__":
    try:
        asyncio.run(main())
    except KeyboardInterrupt:
        pass
