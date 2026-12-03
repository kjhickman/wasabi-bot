# Radio

Wasabi plays internet radio in the caller's voice channel. People use `/radio play station:<…>` or ask in chat ("play some jazz"). The station comes from Radio Browser. Playing again switches stations, and `/radio stop` (or "stop the radio") leaves. Locally, each playing guild gets a `Radio` Durable Object and a Docker container that holds the voice connection. A 30 s watchdog stops the radio when the stream dies or the channel has no listeners.

## Sub-features

- `radio-play` joins the caller's voice channel and replies `Playing **<station>** in <#channel>.`.
- `radio-stays` keeps playing past the watchdog while a listener is present.
- `radio-switch` changes station while already playing.
- `radio-stop` leaves the channel, destroys the container, and replies `Stopped the radio.`.
- `radio-no-voice` refuses with `Join a voice channel first.` when the caller is not in voice.
- `radio-autocomplete` _(human-only)_ suggests stations in the slash command's `station` option.

## How to get to it (user POV)

- Join a voice channel, then run `/radio play` and pick a station, or ask in chat.
- Run `/radio stop`, or ask in chat.

## Driving it with verify.mjs

Preconditions:

- `H doctor` is all `ok`, and Docker is running.
- Wasabi is not already in voice (`H voice --label radio-before` shows `bot.status: 404`).

- **No voice.** Without `listen`, run `H drive --label radio-no-voice "play some jazz on the radio"`. The reply is `Error: Join a voice channel first.` with `-# used /radio play`, and `H voice --label radio-no-voice --expect out` passes.
- **Listener joins.** Run `H listen --label radio`. Its output says the driver is in voice channel `<VERIFY_VOICE_CHANNEL_ID>`.
- **Play.** Run `H drive --label radio-play "play some jazz on the radio"`. The reply reads `Playing **<station>** in <#<voice id>>.` with `-# used /radio play`. Spans include `/radio play outcome=ok`, `radio.boot`, `container.health`, and `container /play`. Then run `H voice --label radio-play`: `bot.channel_id` and `driver.channel_id` are both the voice channel, and `containersStartedThisRun` lists a `cloudflare-dev/radio-…` container.
- **Stays playing.** Wait 40 s, then run `H voice --label radio-stays`. Wasabi is still in the channel, so the watchdog saw an active stream and one listener.
- **Switch.** Run `H drive --label radio-switch "switch the radio to a classical station"`. The reply names a new station, and Wasabi stays in the same channel.
- **Stop.** Run `H drive --label radio-stop "please stop the radio"`. The reply is `Stopped the radio.` with `-# used /radio stop`, and spans include `container.destroy`. Then run `H voice --label radio-stop`: `bot.status` is 404, and only the `proxy-everything` sidecar container remains.
- **Cleanup.** Run `H unlisten --label radio`, which reports that the driver left voice.

## Gotchas

- "jazz" can match a station whose tags merely include jazz (one run played `Christmas FM Non-stop!`). Assert that a station played, not which one.
- If the driver leaves voice while the radio plays, the watchdog stops the radio within about 30 s. That is expected behavior, not a failure.
- The cold first `/radio play` after `launch` boots the container (5 s or more). Later plays are faster.
- The `proxy-everything` sidecar container lives until `H stop`, which removes it.
