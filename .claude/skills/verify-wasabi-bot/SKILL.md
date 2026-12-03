---
name: verify-wasabi-bot
description: Launch Wasabi Bot locally (npm run dev, the Dev Discord application) and prove a behavior end to end in real Discord with no human. The "Wasabi Driver" bot mentions Wasabi, attaches images, and sits in voice. Wasabi's replies, traces, Durable Object rows, and voice state are captured as evidence. Use it to confirm a change works in the running bot and not only in Vitest, for example chat replies, slash commands run through chat, /radio, or the Gateway lifecycle. CI uses it the same way against the Wasabi CI server.
---

# Verify Wasabi Bot

Wasabi Bot's user surface is Discord. People mention or DM it, run slash commands, right-click a message for **Mock**, and listen to `/radio` in voice. Its own HTTP surface is only `/gateway/{status,start,stop}`.

**Verification runs without a human.** A second bot, **Wasabi Driver**, plays the user. Wasabi answers any bot's mention or DM except its own messages (`addressesBot` in `src/chat/index.ts`). Chat offers every slash command to the model as a tool, so "@Wasabi flip a coin" runs the real `/flip` through the real runner and posts its result. The driver can attach files and hold a seat in a voice channel. Everything else is real: the Gateway connection, OpenAI, Radio Browser, and the radio container.

Bots cannot invoke application commands and cannot DM other bots, so a few paths still need a person (see [Human-only paths](#human-only-paths)). Treat those as occasional checks, never as gates.

Everything runs through one helper, which depends on nothing outside the repo:

```sh
H() { node e2e/verify.mjs "$@"; }
H            # usage
```

Run it from the repo root, and define `H` in every agent shell call, because shell state does not carry over between calls. The helper never prints secrets.

## Configuration

- `.dev.vars` holds the Wasabi under test: `DISCORD_BOT_TOKEN` (the Dev application, **WasabiBot (Local)**), a real `OPENAI_API_KEY`, and any non-empty `GATEWAY_CONTROL_TOKEN`.
- `.env.verify` (gitignored, mode 0600) holds the driver and the place: `DRIVER_DISCORD_BOT_TOKEN`, `VERIFY_GUILD_ID`, `VERIFY_CHANNEL_ID`, `VERIFY_VOICE_CHANNEL_ID`. Environment variables override it, which is how CI points the helper at the CI server.
- Places:
  - **Local Dev:** WasabiBot (Local) in **Bot Test Server** (`1248837951115493489`), text channel `#general` (`1248837951866142733`), voice channel `General` (`1248837952402886726`).
  - **CI:** WasabiBot (CI) in **Wasabi CI**. The IDs are in the GitHub variables `CI_GUILD_ID`, `CI_CHANNEL_ID`, and `CI_VOICE_CHANNEL_ID`. The secrets are `CI_DISCORD_BOT_TOKEN`, `CI_GATEWAY_CONTROL_TOKEN`, `CI_OPENAI_API_KEY`, and `DRIVER_DISCORD_BOT_TOKEN`.
  - The same Wasabi Driver application is in both servers.
- If these values are missing, ask the user to create them. A one-off setup wizard made them. It was deliberately left out of the repo.

## Launch

Preconditions: `npm install` is done, Docker (Colima or Docker Desktop) is running, and both config files exist.

```sh
H launch            # port 5199 by default; --port N to change it
```

`launch` refuses to start when:

- **Another `vp dev` for this repo is running.** Both instances would connect with the same Wasabi token and both would answer every event. Ask the user to stop theirs, and never kill it yourself.
- **The port is busy.**
- **An instance it launched earlier is still up.**

It starts `npm run dev -- --port 5199 --strictPort` in its own process group and logs to `.verify/runs/<run-id>/dev.log`. It waits until `/gateway/status` reports `connected: true` with a `lastEvent` (usually `GUILD_CREATE`). The first run builds the radio image (about a minute); later runs take about 15 s.

Local state in `.wrangler/state` persists across runs: the Gateway's `usage`, `seen`, and `voice_states` tables and the synced-commands cache. An empty state also works, because the Durable Object's constructor runs the migrations.

## Doctor

```sh
H doctor
```

This check is read-only. Run it first, and run it again whenever anything looks off. It checks:

- our process is alive, our process group owns the port, and no other dev server for this repo is running
- `/gateway/status`: `mode: dev`, connected, no `error`, and `commandsError: null`
- the Wasabi token resolves, and the commands registered with Discord match the code, as listed in `e2e/smoke-plan.json`'s `commands`. With `ONLY_CHANNEL_ID` set, the bot is shared and this copy doesn't register commands, so doctor skips this check. Each copy would otherwise overwrite the one command list, and several at once hit Discord's rate limit.
- the driver token is valid and the driver is in the test guild

It prints the test place and exits non-zero on any `FAIL`.

## Drive

The driver is the default way to act as a user:

```sh
H drive --label <id> "flip a coin for me"
H drive --label <id> --file e2e/fixtures/green-circle.png "caption this image"
H drive --label <id> --silent "hello everyone"
H listen                    # the driver joins the voice channel
H unlisten                  # the driver leaves the voice channel
```

- **`drive`** posts `<@Wasabi> TEXT` as the driver in the test channel, optionally with an attached file. It waits until Wasabi posts a message that replies to that exact message (`--count N` for several, `--timeout` in seconds, 180 by default). Then it saves evidence and prints the transcript and the app spans. If no reply arrives, it exits non-zero.
- **`drive --expect TEXT`** also fails unless the reply contains TEXT, for example `--expect "-# used /flip"`. Use it whenever the journey has a fixed marker.
- **`drive --silent`** posts the text _without_ the mention and passes only if Wasabi says nothing for 20 s. Use it for "should not answer" journeys. It reads the channel once, 20 s after the post. Silence proves something only if Wasabi was listening, so the check also looks for later mentions of Wasabi by the driver. If the driver mentioned Wasabi after the silent message and Wasabi answered none of those mentions, the check fails. If Wasabi answered one, it prints that mention and the reply. If nothing mentioned Wasabi, it passes and prints that liveness is unproven.
- **`listen`** starts a background process that connects the driver to the Gateway and joins the voice channel. It returns once Discord shows the driver in the channel. Wasabi then counts the driver as a listener, and voice lookups for the driver as the caller succeed. **`unlisten`** leaves the channel, and `stop` runs it for you.
- Chat replies end with `-# used /<command>` when a tool ran. The matching span (`/flip`, `/radio play`, and so on) proves the real command ran.

Side-effect evidence:

- `H sql --label <id> "SELECT kind, user_id, at FROM usage ORDER BY id DESC LIMIT 5"` queries the Gateway Durable Object `gateway-enam` read-only (SELECT/WITH only). Tables: `usage`, `seen`, `voice_states`, `unknown_guilds`.
- `H voice --label <id> [--expect in|out]` saves Wasabi's and the driver's voice channels, plus the Docker containers this run started. With `--expect`, it waits up to 15 s for Wasabi to be in (or out of) the test voice channel and fails if it isn't. Wasabi replies before its container finishes joining or leaving voice.
- `H traces --label <id> --since $(H mark)` saves spans and logs from a point you marked. `drive` already does this, and it waits up to 15 s for the `chat` span to be written.

Recipes for each feature are in [`e2e/features/README.md`](../../../e2e/features/README.md). Read the index, then follow the matching feature file. The driver, its fixtures and these recipes live in `e2e/`, outside `.claude/`, so agents edit them like any other code.

## Human-only paths

These need a person, so they never gate a change. Run them when the slash-command plumbing (`src/gateway/interactions.ts`), command definitions, or the Mock command changes:

- **Direct slash commands:** the 3 s acknowledgement, deferral, deferred edits, ephemeral refusals, and autocomplete.
- **The Mock context menu.**
- **DMs:** Discord won't let a bot open a DM with another bot.

The loop for these:

1. Run `S=$(H mark)`.
2. Start `H await --label <id> --since $S [--contains TEXT]` in the background.
3. Ask the user for one exact action, naming the server, the channel, and the command with its options.
4. Read `transcript.txt`. Slash replies show `[/name by <user>]`.

Ephemeral replies never reach channel history. For those, skip `await` and prove the result with `H traces` (the `interaction <name>` span's `outcome`) plus the user's confirmation.

## Evidence

Everything goes under `.verify/runs/<run-id>/`, which git ignores and which survives `stop`:

- `instance.json` and `dev.log`: what was launched, and the dev server's full log
- `listener.log`: the driver's voice session
- `doctor/<ts>.json`: each doctor report
- `<label>/messages.json`: the driver's trigger message plus every message after it
- `<label>/transcript.txt`: one line per message, with timestamp, message ID, author, `[reply to …]` or `[/cmd by …]`, content, and any files
- `<label>/spans.json` and `<label>/logs.json`: traces with outcomes and attributes (`chat` carries `use`, `history`, `image`, and `dm`; each tool span carries `use: covered`)
- `<label>/sql-*.json`, `<label>/voice-*.json`, `listener/*.json`: state checks
- `<step>-failure/`: when a `smoke` step fails, every span and log since `launch` (`spans.json`, `logs.json`) and `docker logs` of each container this run started (`container-<id>.log`), taken before `stop` removes them
- `teardown.json`: what `stop` did

Proof standards:

- Drive the real user path. The driver is a real Discord user of the bot, over the real Gateway. Never call `/gateway/*` to fake an event, and never add a test-only route.
- Capture both the action and the result. The transcript pairs the driver's message ID with Wasabi's reply to that ID, and the spans show which command ran, with its outcome.
- Check side effects alongside the reply:
  - a chat reply adds one `text` row to `usage`, and the tool it ran settles as `covered`
  - `/radio play` puts Wasabi in the driver's voice channel and starts a radio container, and the radio is still playing after the 30 s watchdog
  - `/radio stop` removes Wasabi from voice and destroys the container
- Don't mock anything. Chat and model commands spend real OpenAI credit, so don't loop them. All driver traffic counts against the driver's 24-hour User Limit of 100 text and 50 image Uses.
- When a run did not prove a journey, report it with the reason. Never count a different path as proof of it.

## Cleanup

```sh
H stop
```

`stop` does the following, in order:

1. Takes the driver out of voice if `listen` is active.
2. Calls `POST /gateway/stop`.
3. Sends SIGTERM and then SIGKILL to the process group it launched, and only that group: it never kills by name.
4. Removes Docker containers that weren't running before `launch`.
5. Confirms the port is free, writes `teardown.json`, and deletes `.verify/current.json`.

It never deletes evidence. Run it after every attempt, failed ones included. Then confirm the proof survived: `ls .verify/runs/<run-id>/<label>/`.

If `.verify/current.json` is gone but something still holds the port, or a `verify.mjs hold-voice` process is still running, look before you act. Kill it only if you launched it in this session.

## CI

The `discord-e2e` job in `.github/workflows/ci.yml` runs alongside `verify` (no `needs`), and deploys don't wait for it. It drives **WasabiBot (CI)** in the **Wasabi CI** server, so CI runs never share a token or a channel with local Dev. Any number of runs go at once, the same way Factory Builders share their bot (see [Factory](#factory)). The job:

1. Starts building the radio image from `voice/Dockerfile` in the background, while `npm ci` runs.
2. Opens its own channel, `#ci-<run id>-<attempt>`, in the `CI_CATEGORY_ID` category.
3. Writes `.dev.vars` from `CI_DISCORD_BOT_TOKEN`, `CI_GATEWAY_CONTROL_TOKEN`, and `CI_OPENAI_API_KEY`, with `ONLY_CHANNEL_ID` set to that channel.
4. Exports `DRIVER_DISCORD_BOT_TOKEN`, `VERIFY_*` from the `CI_*` variables, and `VERIFY_VOICE_LOCK_REF=refs/ci/voice-lock`.
5. Waits for the image build and prints its log. The dev server builds the same Dockerfile and context during `launch`, so it finds every layer cached. A failed prebuild doesn't fail the job, because `launch` builds the image anyway and reports the real error.
6. Runs `launch`, then `smoke`, then `stop` and `channel close`, which always run.
7. Uploads `.verify/runs/` as the `discord-e2e` artifact.

`H smoke` is the fixed gate list. It runs `doctor` first, then the lanes in `e2e/smoke-plan.json` one after another: **chat**, **silence** (`chat-ignored-post`), **radio**, and **silence** again (`chat-ignored`).

The lanes share one channel, and Wasabi reads recent channel history, so a lane running alongside another would see its unanswered requests and act on them. A lane stops at its first failure and skips the rest of its journeys, while the next lanes carry on. `smoke.json` records lane, pass, FAIL, or skip, and the time for each journey. A local run takes about 35–40 s.

The silence check is split in two so that its 20 s window runs during the radio lane instead of after it. `chat-ignored-post` posts the unmentioned message. `chat-ignored` waits until 20 s have passed since that post, then reads the channel once with the `drive --silent` rules. The overlap is safe for three reasons:

- The silent message isn't a request, so the radio lane has nothing to act on when it sees that message in history.
- Every radio reply references its own trigger, and the check ignores those replies. A radio message with no reference would fail the check. It can't make the check pass.
- The radio lane's mentions prove that Wasabi was listening. `chat-ignored` fails if Wasabi answered none of them. Its `smoke.json` entry has `liveness` set to the answered mention and the reply, or to `null` when the radio lane posted no mention, for example because `radio-listen` failed.

If `chat-ignored-post` fails, `chat-ignored` fails too, because it has no message to check.

Run `H smoke` locally the same way to reproduce a CI failure. To check the CI server from a laptop, use a copy of the repo whose `.dev.vars` holds the CI bot's credentials, open a channel of your own with `H channel open`, and set `ONLY_CHANNEL_ID` and `VERIFY_CHANNEL_ID` to it as CI does. Without `ONLY_CHANNEL_ID`, your copy would also answer in every CI run's channel. When you add a journey, add a step to `e2e/smoke-plan.json` in the lane whose state it shares (anything needing voice goes in the radio lane). A step's `do` is one of `drive` (needs `text` and `expect`), `post-unmentioned` (`text`), `check-silence` (`after`, an earlier `post-unmentioned` step), `listen`, `unlisten`, or `voice` (`expect` `in` or `out`). Its `label`, the evidence folder, defaults to its `name`. A new slash command goes in `commands`, or doctor fails. The silence check ignores Wasabi's replies to other messages, so lanes don't trip it.

A fresh channel per run also keeps each run's chat history to itself, so one run's requests and replies can't steer the next. Only the radio lane takes turns, through the voice lock, and it holds the lock for about 25 s. The job has no GitHub concurrency group, because a group keeps only one run waiting and cancels the rest.

## Factory

The software factory's Builders verify in the **Wasabi Factory** server as **WasabiBot (Factory)**, and several can run at once on that one bot:

- **A channel each.** `H channel open --name issue-<n>` creates (or reuses) a text channel in the Builds category and prints its id. It also deletes channels there older than 6 h, left by runs that never closed them. `H channel close --name issue-<n>` deletes it.
- **Wasabi answers only there.** Put `ONLY_CHANNEL_ID=<id>` in `.dev.vars` before `launch`, and set `VERIFY_CHANNEL_ID` to the same id. Every copy of Wasabi gets every message on the shared token, so each ignores mentions, DMs and interactions outside its channel. `doctor` fails if the two ids differ. Prod, Staging, Dev and CI leave `ONLY_CHANNEL_ID` unset and answer everywhere.
- **Voice takes turns.** A bot can be in one voice channel per server, so every run shares the Radio channel. With `VERIFY_VOICE_LOCK_REF=refs/factory/voice-lock`, `listen` pushes that git ref to origin as a lock (a push fails while the ref exists) and `unlisten` or `stop` deletes it. A run waits up to 15 min for the lock, and takes over a lock older than 20 min. Hold voice only for the radio journeys: `unlisten` as soon as they finish.
- **Config:** `FACTORY_DISCORD_BOT_TOKEN`, `FACTORY_GATEWAY_CONTROL_TOKEN`, `FACTORY_GUILD_ID`, `FACTORY_CATEGORY_ID` and `FACTORY_VOICE_CHANNEL_ID`, in `.env.verify` locally and as repo secrets and variables in CI. Map them onto `.dev.vars` and `VERIFY_*` the way the CI job maps `CI_*`. The driver needs Manage Channels there; WasabiBot (Factory) has Administrator, like WasabiBot (CI).

## Other targets

Staging and Prod are deployed Workers with their own applications. AGENTS.md has the read-only checks for them. Do not start Staging's Gateway unless the user asks.
