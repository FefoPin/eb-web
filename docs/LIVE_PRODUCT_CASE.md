# Live Product Case

A fourth meeting mode in the desktop Meetings menu, next to Normal Conversation,
Interview — Candidate and Interview — Interviewer. It is built for product and
finance cases where the facts arrive over time, get corrected, and pick up
constraints. The other modes answer the last question from prep notes; this one
keeps a **case state** and recomputes everything that depends on it.

Status (18 Dec 2026): desktop slice with career questions, implemented and tested. The G2 glasses
app does not have this mode yet (see "Not built yet").

## How to use it

1. Open the Meetings dashboard (`/v1/meeting/dashboard`) and pick **Live Product
   Case** in *Mode*. The Copilot panel shows the case view; the button **Open
   case workspace** opens the full workspace (`/v1/live-case/ui`).
2. In the workspace, choose a sub-mode and press **Start**:
   - **Practice** (default): a synthetic case. Ask clarifying questions; the
     case reveals data only when you ask for it. Each answer you give brings
     the next twist (a smaller adoption number, a new constraint, a corrected
     volume, a causality challenge, "summarize"). **Hint**, **Feedback**,
     **Reference answer** (only after one attempt) and **Next twist** are buttons.
   - **Review**: paste a transcript or notes, one turn per line
     (`Interviewer: …` / `Me: …`), then **Import transcript** and **Feedback**.
     Review never listens to live audio.
   - **Authorized live collaboration**: only for a session where AI assistance
     **and** recording are explicitly permitted. Both boxes must be ticked or
     it refuses to start. **Revoke permission** stops live processing at once.
3. While recording a meeting in this mode, finalized transcript lines feed the
   case only when a case has been started (practice or authorized with both
   permissions). Recording alone never turns it on.
4. **Model analysis** asks the configured LLM for a recommendation grounded in
   the case state. It is on demand, never automatic.
5. **Save note to vault** writes the session as markdown to
   `20_Trabalho/Live Product Case/` — only when you press it. That folder is
   indexed by the vault, so do not export a session whose content you would not
   want retrievable.

6. **Career questions** ("tell me about a time…") show a prepared story instead
   of case reasoning. See the next section.

The **Glasses view** box shows what a G2 rendering would carry: at most three
lines of 58 characters, plain prose, no labels or JSON.

## What the engine does

| Piece | File | Notes |
|---|---|---|
| Calculator | `tools/live_case_calculator.js` | A fixed catalog of formulas by id. Missing inputs and zero denominators are refused; nothing is evaluated as an expression. Rounding happens only at display. |
| Engine | `tools/live_product_case.js` | Number parsing (`$2M`, `15%`, "eighty million"), fact extraction, intents, state revisions, corrections, conflicts, constraints, options, practice flow, feedback, model analysis, compact display, markdown export. |
| Practice cases | `tools/live_case_scenarios.js` | Three synthetic cases: payment processing cost, provider A vs B, courier adjustments. Training data only — no company names, no real figures. |
| Career questions | `tools/career_evidence.js` | Question detection, pack validation, story matching, claims. |
| Workspace | `tools/live_case_workspace.html` | Served at `/v1/live-case/ui`. All text is escaped before rendering. |
| Wiring | `tools/meeting_modes.js`, `tools/g2_static_provider.js`, `tools/meeting_dashboard.html` | New strategy `live_product_case`; routes under `/v1/live-case/*`; dashboard Copilot panel. |

Rules the state keeps:

- **Facts carry provenance**: value, evidence class (`case_provided`,
  `user_confirmed`, `uncertain`), source turn and status (`active`,
  `superseded`, `conflict`, `unconfirmed`, `rejected`).
- **Corrections supersede** ("actually", "correction", "I meant"…): the old
  value stays in history; every calculation is recomputed from active facts.
  A different value *without* a correction cue becomes a **conflict** and the
  glasses ask "Confirm annual processing fees: $2M or $2.5M?" instead of
  guessing.
- **Spoken teen/ty numbers** from speech ("eighteen"/"eighty") wait for
  confirmation before any calculation uses them.
- **Candidate numbers are assumptions**, never case facts. Live, a line with
  first-person proposal phrasing ("I would", "if we") counts as the candidate.
  Hypothetical phrasing ("imagine", "let's say") also stores an assumption.
- **Constraints exclude options**, not the whole case (e.g. "no
  payment-provider migration this year" marks provider routing as excluded).
- **New session, empty state**: nothing carries over between cases.

## Career questions

"Tell me about a time…", "what are you most proud of", "your CV says…" open a
**career window**. The glasses view shows one line from the best matching story,
and the workspace shows the rest (situation, your part, decision, learning,
evidence level, what not to say), plus up to two alternatives.

- **Source**: `99_Config/career-evidence.json` in your vault, a small pack you
  write yourself. Copy `config/career-evidence.example.json` and replace its
  invented stories. It is JSON, so the vault index (Markdown only) does not read
  it, and it is in `.gitignore`. Edits are picked up without a restart.
- **No model**: matching is by topic and keyword rules. Stories, career questions
  and answers are left out of the model prompt and out of the exported note.
- **Nothing fits → it says so**, instead of showing the nearest story.
- **Figures said while the window is open are not case facts.** It closes when a
  case question arrives, on "back to the case", with the **Back to the case**
  button, or after five minutes.
- **Follow-ups** switch the line: your role, the decision, what you learned, the
  result. Without a `result` in the pack it says "No verified result to quote".
- **Unverified CV figures** go in `claims` with the wording that is safe to say.
  A question about one shows that wording; quoting one yourself is flagged in the
  workspace; a story that contains one is dropped from the pack. Job-search
  material is always dropped.
- In **Practice** a career question does not use up a twist, and the answer is not
  graded as a case answer. The permission rules of the authorized sub-mode apply
  here too.

## Model analysis safety

- The model receives the case state (facts, constraints, calculations, options,
  open questions, last six turns) and nothing else: no vault, no career
  archive, no other meetings. GLM is skipped.
- The model may not write figures. It refers to them as `{tokens}` (e.g.
  `{required_savings}`) and the engine fills in the calculator's value. Any
  figure it writes itself — digits or words like "one percent" — must match a
  fact or calculation, otherwise it gets one corrective retry; a second failure
  keeps the calculator view.
- A result computed against an older revision is discarded as stale.
- In practice, analysis and the reference answer open only after one attempt.

Measured on the live provider (16 Dec 2026, payment-cost case): 3/3 analyses
accepted, 12–13 s each (the first draft is usually rejected for an
unsupported figure and the retry passes).

## API

All `POST` bodies are JSON. Every response carries the full `state`.

| Route | Body | Effect |
|---|---|---|
| `GET /v1/live-case/state` | — | `state`, `scenarios`, `modeActive`, `listening` |
| `GET /v1/live-case/ui` | — | workspace page |
| `GET /v1/live-case/export.md` | — | markdown of the current session |
| `POST /v1/live-case/start` | `{submode, caseId?, consent:{aiAllowed, recordingAllowed}}` | 409 `consent_required` for authorized without both |
| `POST /v1/live-case/input` | `{text, role: interviewer\|candidate\|unknown}` | practice replies come back as `reply` |
| `POST /v1/live-case/fact` | `{key, value, unit?: "percent"}` | typed correction (user-confirmed) |
| `POST /v1/live-case/fact/confirm` · `/fact/reject` | `{id}` | settle a conflict / unconfirmed value |
| `POST /v1/live-case/career` | `{question}` | finds a story for a typed question |
| `POST /v1/live-case/career/select` · `/career/back` | `{id}` · — | other story · close the window |
| `POST /v1/live-case/import` | `{text}` | review sub-mode |
| `POST /v1/live-case/analyse` | `{question?}` | model analysis (see above) |
| `POST /v1/live-case/{next,hint,feedback,reveal,end,reset,pause,resume,revoke}` | — | |
| `POST /v1/live-case/export` | — | writes the note to the vault |

WebSocket event: `{type: "live_case", revision, status, submode, displayText}`.

## Tests

```powershell
node --test tools/live_product_case.test.js tools/meeting_modes.test.js tools/meeting_mode_settings.test.js tools/interview_routes.test.js
```

`live_product_case.test.js` covers the calculator against the handoff fixtures
(2% → 1.7%, correction to $80M → 2.5% / 2.125% with the $300k target
unchanged, $200k and $50k bank shifts, PSP break-even $8.70 and +$52 / −$148,
70 → 85% = +15 pp / +21.43%, 166.67 h, $250k net recovery, USD 535), fact
extraction, conflicts, confirmations, constraints, consent gating, practice
flow, review import, feedback, the compact display and every model-output
guard. `interview_routes.test.js` boots a provider on port 4103 and drives the
routes over HTTP. All pure in-memory except that route test, which restores the
config files it touches.

## Not built yet

- **G2 glasses app**: the phone/G2 app has its own mode list; adding the case
  view there needs an app version bump and a repack.
- **Speaker roles in live audio**: the transcript has no reliable
  interviewer/candidate role; the engine uses phrasing. A per-speaker role
  setting would be better. The same applies to career answers: a line from an
  unknown speaker inside the career window is taken as your answer.
- **Career questions are detected in English only.**
- **Fact extraction** is rule-based and covers the finance/payments vocabulary
  of the three cases. Unusual phrasings are not bound to a fact (they are
  ignored rather than guessed); use the workspace's manual fact entry.
- Model-written narrative is checked for figures, not for reasoning quality.
