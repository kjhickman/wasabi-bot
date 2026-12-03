# Wasabi Bot verification map

This directory is the maintained source for verifying Wasabi Bot's user-facing behavior. Read this index before driving the bot, then use the matching feature file as the recipe.

## Baseline preconditions

- `H` is the shell function `H() { node .claude/skills/verify-wasabi-bot/scripts/verify.mjs "$@"; }`, run from the repo root. Define it in each agent shell call.
- `H launch` succeeded and `H doctor` reports only `ok`, including the two driver checks.
- The place is the one in `.env.verify` (local: **Bot Test Server**, `#general`, voice channel `General`) or the CI variables (CI: **Wasabi CI**).
- The driver, **Wasabi Driver**, is the user. It mentions Wasabi, attaches files, and joins voice. No person is needed, except on the paths marked human-only.
- Never drive an instance this run did not launch. Never run while another dev server for this repo is up, because the second one would answer every event too.

## Driving conventions

- Act through `H drive --label <sub-feature-id> "<what a user would type>"`. Phrase the request the way a person would ("flip a coin for me"), not as a tool name.
- A chat reply that ran a command ends with `-# used /<command>`. Assert that line, plus the `/<command>` span in `spans.json`.
- Use `H drive --silent` for journeys where Wasabi must say nothing.
- Use `H listen` before any voice journey, and `H unlisten` (or `stop`) afterward.
- Labels match the sub-feature IDs below and become the evidence folder names.
- Model replies vary. Assert structure (the reply exists, the `used /x` line, attachments, spans, rows), not exact wording, except where a command's output is fixed.

## Proof and skip reporting

- Visible proof: `transcript.txt` pairs the driver's message ID with Wasabi's `[reply to <that id>]`.
- Path proof: `spans.json` shows `chat outcome=ok` and, for tool journeys, the `/<command>` span with `outcome=ok` and `use: covered`.
- State proof: `H sql` for usage rows, and `H voice` for voice channels and containers.
- Human-only journeys (direct slash commands, the Mock context menu, DMs) are reported as `not run (human-only)` unless a person took part. Never mark them verified because the chat route to the same command passed.
- Report every journey you could not run, with the command you tried and the missing precondition.

## Feature entry contract

Each feature file starts with an H1 title and one paragraph describing the user-visible behavior. It then uses exactly four H2 sections in this order.

1. `Sub-features` lists short IDs with one line for each behavior. Human-only IDs are marked _(human-only)_.
2. `How to get to it (user POV)` lists every user entry point.
3. `Driving it with verify.mjs` starts with `Preconditions:` and uses labeled bullets that pair each user action with an exact command and the observable result.
4. `Gotchas` lists traps that can waste or invalidate a verification run.

## Features

- [Gateway lifecycle](./gateway-lifecycle.md) covers start, the connected status, command sync, driver readiness, and stop.
- [Chat replies](./chat.md) covers mentions, history, staying silent when not mentioned, and DMs _(human-only)_.
- [Quick commands](./quick-commands.md) covers `/flip`, `/choose`, `/roll`, `/qr`, and `/help` through chat, plus the direct slash path _(human-only)_.
- [Model commands](./model-commands.md) covers `/conch`, `/caption`, `/imagine`, and `/edit` through chat, with usage accounting.
- [Radio](./radio.md) covers playing in the driver's voice channel, staying past the watchdog, switching, and stopping.
- [Mock](./mock.md) covers the message context-menu command _(human-only)_.
