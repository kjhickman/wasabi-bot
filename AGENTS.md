# AGENTS.md

A Discord Gateway bot running on Cloudflare Workers. See `README.md` to run Dev.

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
- `lint/`: the `wasabi/no-comments` lint rule
- `scripts/`: `deploy.sh` (build and deploy Staging or Prod, run by CI) and `staging.sh` (start, stop or check Staging's Gateway)
- `test/`: Vitest tests and fixtures
- `e2e/`: `verify.mjs`, the driver that plays a Discord user against a running Wasabi, for the `verify-wasabi-bot` skill and CI's `discord-e2e` job, with its `fixtures/` and a recipe per feature in `features/`. `smoke-plan.json` holds the slash commands doctor expects and the journeys `smoke` runs in CI, as data, so adding to them doesn't touch the driver, which the factory gate holds.
- `.github/factory/` and `.github/workflows/factory-*.yml`: the software factory, where agents run Claude Code with pstack in CI as the Wasabi Factory GitHub App. When the repo owner adds `factory:ready` to an issue they opened, `factory-build.yml` builds it on `factory/issue-<n>`, verifies it in Discord in its own `#issue-<n>` channel, and opens a PR whose body shows the change with the vendored `.claude/skills/show-me` skill. If the agent needs a decision, it asks on the issue and labels it `factory:blocked`. At most `FACTORY_MAX_BUILDERS` Builders run at once (repo variable, default 3). Each holds a slot ref `refs/factory/builder-slot-<i>` through `.github/factory/slots.ts`. A Builder that finds no free slot within 10 minutes labels its issue `factory:queued`, and a finishing Builder or the hourly rework run starts queued issues in the slots that free up. `factory-triage.yml` runs `.github/factory/triage.ts` and a read-only agent when the owner opens, edits or comments on an open issue they opened, unless a Builder owns it. It posts one sticky comment that restates the goal, asks at most 3 questions with recommended answers, and suggests acceptance criteria, and it sets `size:S|M|L` and `risk:low|medium|high`. `factory:ready` stays the owner's unless the repo variable `FACTORY_AUTO_READY` is `on`. Then triage adds it to a clear, `S`, low-risk issue with no `factory:*` label, or to a `factory:blocked` issue whose question the owner's comments settled. `factory-review.yml` reviews each factory PR with `pstack:interrogate`, or any PR the owner labels `factory:review`, and records the verdict as the `factory/review` status. `factory-rework.yml` runs `.github/factory/rework.sh` after CI or a review finishes, on each push to `main`, and hourly. It checks every open factory PR. When the review has findings or CI fails twice, it labels the issue `factory:rework` so the Builder answers on the same branch. When the PR conflicts with `main`, it starts a rebase round the same way. The Builder rebases the branch onto `main` and force-pushes it with a lease, so it never overwrites a push it didn't see. A PR that's only behind `main` is left alone. Rework and rebase rounds count separately, and after 3 of either it labels the issue `factory:needs-human`. `factory-gate.yml` runs `.github/factory/gate.ts` whenever a factory PR's head, CI or review changes. It decides whether the PR would be safe to merge with no human: origin, size, held paths, CI, the review, and a `pstack:blast-radius` run that sets a risk level and says whether a revert would undo the change, cached as the `factory/risk` and `factory/door` statuses. A one-way door holds the PR. It reports as the `factory/gate` status and one sticky comment that leads with risk, door and size, and logs its last call against Kyle's on the pinned "Gate shadow log" issue. The repo variable `FACTORY_AUTO_MERGE` is its switch (`gh variable set FACTORY_AUTO_MERGE --body on` or `off`), and off or unset keeps it in shadow mode. When it's on, a pass labels the issue `factory:safe` and rebase-merges the PR right away with the App token, pinned to the head it judged, so `main`'s CI and the Staging deploy run. A hold that rework can't answer labels the issue `factory:needs-human`. When a factory PR merges, the Gate removes the `factory:*` labels left on its issue. Each Builder, Reviewer, risk and triage agent run uploads its Claude session, redacted and age-encrypted, as a `factory-transcript-…` artifact, since anyone can download this public repo's artifacts. For a retro, `npm run factory-transcripts -- issue <n>` fetches and decrypts an issue's runs with the key at `~/.config/wasabi-factory/transcripts.key`. `factory-smoke.yml` proves an agent can start there.

## Investigating issues

Prod is the `prod` env (Worker `discord-bot-prod`). Use `cf` or `npx wrangler` to inspect it:

- `(. ./.env.prod && curl -fsS --max-time 10 -H "Authorization: Bearer $GATEWAY_CONTROL_TOKEN" "$GATEWAY_URL/gateway/status")`: shows the gateway's lifecycle state, its last error, and any command sync error
- `npx wrangler tail --env prod`: streams live logs. Workers Logs keeps history; browse it in the Cloudflare dashboard for `discord-bot-prod`.
- `npx wrangler deployments list --env prod` / `npx wrangler secret list --env prod`
- `cf cli search "<task>"`: finds the right `cf` command. Then run `<command> --help`.
- `cf docs search "<question>"`: searches the Cloudflare docs

Staging is the `staging` env (Worker `discord-bot-staging`), with its own Discord application. The same commands work with `--env staging`, and `npm run staging -- status` shows its Gateway. Its Gateway is usually Stopped on purpose, and it stops itself 2 hours after a start; don't start it unless the user asks.

## Working here

- Verify with `npm run check` and `npm test`; while iterating, `npm run typecheck` and `npx vp test run <file>`.
- Commit messages are one line starting lowercase: aim for 50 characters, 72 at most, no body. The commit-msg hook enforces this.
- Write code without comments: carry the why in names and test names. Lint enforces the ban.
- Pushing to `main` deploys to Staging. Pushing a `v*` tag on a commit on `main` deploys that Release to Prod. CI verifies the commit first, then runs `npm run deploy -- staging|prod`. Don't create or push tags unless the user asks.
- Rolling back Prod means running CI on an earlier Release's tag: `gh workflow run ci.yml --ref <tag>`. It works from `v0.2.0` on. Only roll back when the user asks.
- Dependencies are pinned to exact versions. When upgrading, pin `wrangler` and `miniflare` to the exact versions `@cloudflare/vite-plugin` depends on, and pin `tsrs` and the `vite` and `vitest` overrides to the versions `vite-plus` depends on. This keeps one copy of each in the tree. `npm ls wrangler miniflare tsrs vitest vite` confirms it.
