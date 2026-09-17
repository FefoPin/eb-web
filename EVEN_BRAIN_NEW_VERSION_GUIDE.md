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
