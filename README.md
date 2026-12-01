# Discord bot

A Discord Gateway bot on Cloudflare Workers.

## Run and deploy

Test the bot locally first. Fill `.dev.vars` (from `.dev.vars.example`) with the **dev application's** settings, then run `npm run dev`. It starts the Worker, connects to Discord, and syncs the dev application's slash commands when they've changed. Press `e` then Enter to open Cloudflare's Local Explorer, which shows the Worker's traces, logs and Durable Object storage. Stop it with Ctrl-C.

`/radio` runs each guild's voice connection in a container, so `npm run dev` needs Docker running (Docker Desktop or Colima). The first run builds the image, which takes a minute. `npm run deploy` needs Docker too, but only to build the radio image, once for each committed version of `voice/`. Staging and Prod share that image, and the deploy refuses to run while `voice/` has uncommitted changes (see [ADR 0006](docs/adr/0006-the-radio-image-is-built-once-per-voice-tree.md)). A deploy never stops a playing Radio; each Radio keeps the image it started with until it stops, and the next `/radio play` starts the new image.

### Staging

Every push to `main` deploys **Staging** (Worker `discord-bot-staging`), which runs the **staging application** in a private test guild. Its Gateway starts Stopped, so start it while you're testing. It stops itself 2 hours after you start it, and starting it again resets the 2 hours:

```sh
npm run staging -- start   # connect and sync the staging application's commands
npm run staging -- status  # stopAt shows when it will stop itself
npm run staging -- stop
```

These read `GATEWAY_URL` and `GATEWAY_CONTROL_TOKEN` from `.env.staging`. Stop it when you're done anyway. A Started Gateway keeps its Durable Object billed, and left Started all month it would add about $12.50 to the account. A Stopped one costs almost nothing.

### Releasing

A **Release** is a `v*` tag on a commit on `main`. Pushing one runs CI on that commit and deploys it to **Prod** (Worker `discord-bot-prod`). Tag a commit only after its Staging deploy has finished, so Prod reuses the radio image Staging built rather than building its own at the same time. Nothing else in the repo needs editing:

```sh
git fetch origin
git tag v0.2.0 origin/main
git push origin v0.2.0
```

To roll back or redeploy, run CI on an existing tag: `gh workflow run ci.yml --ref v0.2.0`. GitHub runs the workflow as it was at that tag, so this works for `v0.2.0` and later. `v0.1.0` predates it; to get back to it, use `npx wrangler rollback --env prod`. `/gateway/status` and `npx wrangler deployments list --env prod` show which Release is running.

## Commands

| Command                                  | Purpose                                                        |
| ---------------------------------------- | -------------------------------------------------------------- |
| `npm install`                            | Install dependencies and generate Worker types                 |
| `npm run dev`                            | Run locally and connect                                        |
| `npm run check`                          | Check formatting, lint, and types (`npx vp check --fix` fixes) |
| `npm run typecheck`                      | Check types only                                               |
| `npm test`                               | Run tests                                                      |
| `npm run worktree -- <branch>`           | Make a worktree for new work, after removing long-merged ones  |
| `npm run deploy -- staging\|prod`        | Deploy one environment (CI runs this)                          |
| `npm run staging -- start\|stop\|status` | Start, stop or check Staging's Gateway                         |

Rerun `npm install` after changing `wrangler.jsonc` to regenerate Worker types.
