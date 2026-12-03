# Gateway lifecycle

The bot's Discord Gateway starts when Dev launches, stays connected and receives events, syncs the slash commands to Discord, and disconnects cleanly when stopped. Users see this only as whether the bot is online and answering. The agent drives all of it.

## Sub-features

- `gateway-start` connects to Discord and reaches `GUILD_CREATE` after launch.
- `gateway-commands` registers exactly the code's commands with the application.
- `gateway-status` reports mode, connection, last event, and errors.
- `gateway-answers` delivers a driver mention to the bot, and the bot replies.
- `gateway-stop` closes the session, so the bot stops answering.

## How to get to it (user POV)

- An operator runs `npm run dev`, which starts the Gateway through the vite plugin.
- An operator calls `GET|POST /gateway/{status,start,stop}` with the bearer token.
- In Discord, the bot shows as online and answers mentions.

## Driving it with verify.mjs

Preconditions:

- No instance from this skill is up (`.verify/current.json` is absent).
- No other dev server for this repo is running.

- **Start.** Run `H launch`. Its output ends in `Ready: {... "connected":true,"lastEvent":"GUILD_CREATE","error":null,"commandsError":null}`.
- **Status and sync.** Run `H doctor`. Every line is `ok`, including `registered commands match the code`, `driver token is valid`, and `driver is in the test guild`.
- **Answers.** Run `H drive --label gateway-answers "say hi in three words"`. The transcript shows Wasabi's `[reply to <driver message id>]`.
- **Stop.** Run `H stop`. `teardown.json` shows `gatewayStop.started: false` and `connected: false`, plus `portFree: true`.
- **Proof.** `ls .verify/runs/<run-id>/` lists `dev.log`, `instance.json`, `doctor/`, `gateway-answers/`, and `teardown.json`. `dev.log` contains `Gateway started.` and `Gateway ready`.

## Gotchas

- `lastHeartbeatAck` is `null` for the first heartbeat interval, about 41 s. That is not a failure.
- In `dev` mode, `started` defaults to false, so the Gateway connects only because the vite plugin posts `/gateway/start`. When `dev.log` shows `Gateway did not start`, the control token or the port is wrong.
- Command sync is skipped when the cached JSON in DO storage matches the code. Doctor compares against Discord's registered list, so a stale registration still shows up.
- Each `launch` uses one of Discord's daily session starts. Watch `dev.log` for `Gateway is out of session starts`.
