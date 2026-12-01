# AGENTS.md

A Discord Gateway bot running on Cloudflare Workers. See `README.md` for setup and commands.

## Stack

- TypeScript on Cloudflare Workers (`wrangler.jsonc`), with Hono for HTTP routes
- A Durable Object (`DiscordGateway`, SQLite storage) holds the single Discord Gateway WebSocket. A Durable Object alarm checks the connection every 30 seconds. In Prod and Staging, a cron every 15 minutes restarts that alarm loop if it ever stops.
- `/radio` plays internet radio in voice channels. Each guild that's playing gets a `Radio` Durable Object, which starts a Cloudflare Container (Node, `@discordjs/voice`, ffmpeg) for the voice connection and stream. The container's voice joins and leaves go through `DiscordGateway`'s connection. Stations come from Radio Browser.
- OpenAI writes chat replies when someone mentions or DMs the bot, and some slash commands use it too
- `discord-api-types` for Discord types
- Vite+ (`vp`) for dev, build, format, lint, and tests (Vitest). `tsrs` for type checking.

## Layout

- `src/index.ts`: Worker entry (fetch and scheduled handlers, DO export)
- `src/app.ts`: `/gateway/{status,start,stop}` control routes, protected by a bearer token
- `src/*.ts`, the shared modules: `discord.ts` (Discord REST helpers), `openai.ts` (models and OpenAI calls), `usage.ts` (counting Uses against the User and Shared Limits), `storage.ts` (the Gateway's SQLite migrations, pruning and duplicate-event claims), `log.ts`, `env.ts`
- `src/gateway/`: the Durable Object lifecycle, the WebSocket connection, and interaction handling
- `src/chat/`: replies to mentions and DMs using OpenAI, with slash commands available as tools
- `src/commands/`: slash and message commands, registered in `index.ts` and run by `runner.ts`, which charges their Uses
- `src/radio/`: the `Radio` Durable Object, the callback its container uses to reach the Gateway, and Radio Browser lookups
- `voice/`: the radio's container image and its server, which holds the voice connection and streams the station. It has its own `package.json`; `npm install` at the root installs it too.
- `lint/`: the `wasabi/no-comments` lint rule, and `comments-baseline.json`, the comments it still allows
- `scripts/`: `deploy.sh` (build and deploy Staging or Prod, run by CI), `staging.sh` (start, stop or check Staging's Gateway) and `worktree.sh` (make a worktree for new work)
- `test/`: Vitest tests and fixtures. When writing tests, read `CODING_STANDARDS.md` for the fakes to use and what to assert.

## Investigating issues

Prod is the `prod` env (Worker `discord-bot-prod`). Use `cf` or `npx wrangler` to inspect it:

- `(. ./.env.prod && curl -fsS --max-time 10 -H "Authorization: Bearer $GATEWAY_CONTROL_TOKEN" "$GATEWAY_URL/gateway/status")`: shows the gateway's lifecycle state, its last error, and any command sync error
- `npx wrangler tail --env prod`: streams live logs. Workers Logs keeps history; browse it in the Cloudflare dashboard for `discord-bot-prod`.
- `npx wrangler deployments list --env prod` / `npx wrangler secret list --env prod`
- `cf cli search "<task>"`: finds the right `cf` command. Then run `<command> --help`.
- `cf docs search "<question>"`: searches the Cloudflare docs

Staging is the `staging` env (Worker `discord-bot-staging`), with its own Discord application. The same commands work with `--env staging`, and `npm run staging -- status` shows its Gateway. Its Gateway is usually Stopped on purpose, and it stops itself 2 hours after a start; don't start it unless the user asks.

Local dev (`npm run dev`) records the Worker's traces in Cloudflare's Local Explorer. Query them with read-only SQL:

```sh
curl -sS -X POST http://localhost:5173/cdn-cgi/local/explorer/api/local/observability/query \
  -H 'Content-Type: application/json' \
  -d '{"sql":"SELECT name, outcome, error, duration_ms, json(attributes) FROM spans ORDER BY start_ms DESC LIMIT 20"}'
```

- If that answers, the user's dev server is running: reproduce against it. Otherwise start `npm run dev` in the background and tell the user, since only one dev server can hold port 5173 and the dev application's Gateway.
- `POST .../local/observability/clear` empties the store for a clean repro. `SELECT sql FROM sqlite_master` shows the `spans` and `logs` columns.
- Find spans by `name` (`chat`, `openai.response`, `/<command>`, `fetch`) and `attributes`. The root span is often an unrelated `alarm`, because Gateway events run inside its Durable Object.
- Spans carry the detail; the `logs` table holds little. Slash Commands run directly aren't traced yet (#45).

## Working here

- Work you'll commit happens in its own worktree, and the main checkout stays on `main`. `npm run worktree -- <branch>` makes one at `.worktrees/<branch>` off a fresh `origin/main`, installs dependencies and links the local `.env.*` and `.dev.vars*` files. It first removes clean worktrees and branches whose PR merged over a day ago. Name the branch `<n>-<slug>` for issue #n, or `<slug>` without one. Commit there, run `/code-review` against `origin/main`, fix its findings in new commits, then push, open a PR (with `Closes #n` for an issue), and stop: the user merges.
- Verify with `npm run check` and `npm test`; while iterating, `npm run typecheck` and `npx vp test run <file>`.
- Commit messages are one line starting lowercase: aim for 50 characters, 72 at most, no body. End with `, refs #n` when the work has an issue. The commit-msg hook enforces all but the ref.
- Write code without comments: carry the why in names and test names. Record a decision in `docs/adr/` only when it passes the bar in `.agents/skills/domain-modeling/ADR-FORMAT.md`. Lint enforces the ban; `lint/comments-baseline.json` only shrinks.
- Pushing to `main` deploys to Staging. Pushing a `v*` tag on a commit on `main` deploys that Release to Prod. CI verifies the commit first, then runs `npm run deploy -- staging|prod`. Don't create or push tags unless the user asks.
- Rolling back Prod means running CI on an earlier Release's tag: `gh workflow run ci.yml --ref <tag>`. It works from `v0.2.0` on; see `README.md`. Only roll back when the user asks.
- Dependencies are pinned to exact versions. When upgrading, pin `wrangler` and `miniflare` to the exact versions `@cloudflare/vite-plugin` depends on, and pin `tsrs` and the `vite` and `vitest` overrides to the versions `vite-plus` depends on. This keeps one copy of each in the tree. `npm ls wrangler miniflare tsrs vitest vite` confirms it.

## Agent skills

### Issue tracker

Issues live in GitHub Issues on `kjhickman/wasabi-bot`, managed with the `gh` CLI. See `docs/agents/issue-tracker.md`.

### Triage labels

The five default triage labels, each named after its role (`needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`). See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: one `GLOSSARY.md` and `docs/adr/` at the repo root. See `docs/agents/domain.md`.
