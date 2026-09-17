# EB-Web

EB-Web is the browser interface for a local knowledge workspace, meetings,
search, actions, calendar and optional integrations. It runs without smart
glasses. Each installation uses its own external vault and local settings.

This repository contains application code, synthetic tests and configuration
examples. It contains no personal vault, meeting recordings, imported
conversations, credentials or history from the original repository.

## Start on Windows

Install Node.js 24 or newer, then open PowerShell in this repository:

```powershell
npm install
npm start
```

Open the local address printed by the launcher (normally
http://127.0.0.1:4011). Use **System / Guided Setup** to choose your vault and
configure the providers you want. Add provider credentials through **System /
Secrets**; they belong in local storage, never in this repository. Features
that use transcription or an AI provider require your own provider account.

The launcher creates a personal vault outside the code checkout. To choose a
different folder before the first launch:

```powershell
$env:G2_KNOWLEDGE_VAULT = Join-Path $env:USERPROFILE 'Documents\My-EB-Vault'
npm start
```

Keep the vault outside this repository. Runtime notes, imported conversations,
meeting transcripts, diagnostics and preferences belong to that installation.
The code can be shared while each person keeps their own data.

## Optional conversation capture

Enable conversation ingestion and the providers you use under **System /
Integrations**, then run `npm run start:capture`. The local capture service
stores imported conversations in your external vault. The browser userscript
is `tools/conversation-capture/even-capture.user.js`; pair it with your own
local capture service. This integration stays off until you enable it.

## Meeting audio

Meeting transcription uses a Python helper on Windows to capture both the
microphone and system audio (including remote meeting participants). Install
Python 3.11 or newer and its packages before starting a transcription:

```powershell
py -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r requirements-audio.txt
```

The `.venv` folder is local and excluded from Git. Capture uses Windows WASAPI;
EB-Web does not capture audio through the browser. The current audio helper
is Windows-only. Other platforms can run the web interface, but do not have
this built-in microphone/system-audio transcription path.

## Optional EB-Glasses and EB-Mobile

If you own compatible Even Realities G2 glasses, enable the G2 and mobile
companion options under **System / Devices** and configure your own connection
settings. Both are disabled on a new EB-Web installation. The browser app
does not require the Even SDK, an iPhone, a relay or glasses.

The optional companion source lives in `tools/meeting-hub-app`. Install its
dependencies only when using the glasses:

```powershell
npm run app:install
npm run app:build
npm run start:mobile
```

For companion development, use `npm run app:dev`. External relays and device
pairing need configuration for your own devices and accounts.

## Validation

```powershell
npm test
npm run gates
npm run scan
```

The release manifest records exactly which source files were exported. The
builder accepts an explicit file allowlist, checks relative imports, scans
for credentials and personal identifiers, installs dependencies and runs the
exported tests and regression gates. A build made with `--skip-install` is
marked as an unverified candidate.

Use a new private repository for this exported tree. Do not attach the Git
history of a repository that also held a vault.
