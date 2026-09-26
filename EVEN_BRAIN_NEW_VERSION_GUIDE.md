# EB-Web installation guide

Run `npm install` and `npm start` with Node.js 24 or newer. Open the local
address printed by the launcher. EB-Web is the primary application and runs
without glasses or a mobile companion.

Use System / Guided Setup to configure your installation. Keep the vault
outside the code repository; each person owns their own notes and data.
Provider credentials belong in System / Secrets and are stored locally.

For Windows meeting audio, install Python and run the setup commands in
README.md under Meeting audio. Transcription requires a configured provider
and its credentials. The current capture helper records microphone and
system audio through Windows WASAPI.

If you own G2 glasses, enable G2 and the mobile companion under System /
Devices, then follow the optional companion instructions in README.md.
Configure relays using your own accounts and endpoints.

Before upgrading, back up your external vault and local settings. Upgrade
the code separately, install dependencies again, and run `npm test`,
`npm run gates` and `npm run scan`.

## Capturing ChatGPT and Claude conversations

A Tampermonkey userscript copies your ChatGPT and Claude web conversations into
your vault. It posts only to `http://127.0.0.1:<capture port>`; nothing is sent
anywhere else, and the capture server must be running for anything to be saved.

Install Tampermonkey, then open `http://127.0.0.1:4025/even-capture.user.js` and
accept the installation. The script declares that same address as its update URL,
so later versions are picked up automatically — you do not paste it again.

It saves in two ways:

- **Live.** While a conversation is open, it waits for the reply to stop
  streaming, then reads the conversation from the site's own API (with your
  session) and sends it. The page is used only to notice that something changed,
  never as the source of the text: ChatGPT and Claude rename their markup without
  notice, and ChatGPT only keeps the last turns in the page. Only the branch you
  see is saved; regenerated answers and edited prompts you moved away from are not.
- **Sweep.** Once a night it asks ChatGPT's and Claude's own APIs for
  conversations updated since the last sweep. This is what catches conversations
  you never opened on this machine, including ones asked on your phone.

The sweep only runs while a tab for that site is open. If you go a few days
without opening one, the sweep reaches further back the next time it runs.

If you set `conversation_ingestion.capture.port` to something other than 4025,
open the script from that port instead. The server stamps its own address into
the script it serves, including the update URL.

### Checking that it is actually working

The quickest check is the status light in the bottom-right corner of the site
(userscript 0.11+):

| Colour | Meaning |
|---|---|
| green — *Em dia* | connected, and something synced in the last 26 hours |
| blue — *Salvando… / Sincronizando* | working right now |
| orange — *Desatualizado* | connected, but nothing has synced for 26+ hours |
| red — *Brain desligado*, *Faça login*, *Bloqueado (política)*… | needs you; the card says what to do |

Click it for a card with this conversation's saved state, the last sync, the last
live capture and the next automatic run, plus *Salvar esta conversa*,
*Sincronizar agora*, *Sincronizar tudo* and, when red, *Tentar de novo*. Its dates
come from the capture server (`GET /v1/capture/pill`), so every tab agrees.

For the detail behind it: a sweep that finds nothing and a sweep that never ran
look identical in the server's ingest log, so do not use the log for this. The
userscript reports what it did to
`99_Config/capture-review/userscript-telemetry.json` in your vault, with one
entry per provider:

| Field | What it tells you |
|---|---|
| `last_seen_at` | the script is loaded and heartbeating |
| `last_sweep_at`, `last_sweep_mode` | when the last sweep ran, and which kind |
| `last_sweep_scanned` | conversations the window covered |
| `last_sweep_sent` | how many were actually sent |
| `last_sweep_error` | `policy_gate`, `no_session`, or a failure reason |
| `last_capture_at` | the last live capture |

`scanned: 0` with `last_sweep_error: null` means the sweep ran, the API answered,
and nothing had changed in the window. That is the healthy idle state — but it is
also what a stale window looks like, so compare `last_capture_at` against what you
know you have written recently before concluding all is well.

If `last_sweep_error` is `policy_gate`, the site showed an acceptable-use
interstitial instead of the app; accept it in the browser and the next sweep runs
normally. If it is `no_session`, log in again.

### If a conversation is missing

Open the pill menu in the corner of the ChatGPT or Claude tab:

- **Sync now** re-checks roughly the last day and a half.
- **Sync missed nights** reaches back to the last successful sweep.
- **Full sync** re-reads the whole configured window (about two months).

Re-sending costs nothing: the server dedupes by conversation id and content hash,
so a conversation that has not changed is not written again.

Version 0.9.1 widened the nightly window. Before it, the sweep looked back only
six hours from the previous sweep, and because a sweep advances that marker even
when it finds nothing, a conversation updated earlier the same day could fall
into a gap and never be looked at again — while every sweep kept reporting a
healthy `scanned: 0`. The nightly run now always reaches back at least as far as
Sync now does.
