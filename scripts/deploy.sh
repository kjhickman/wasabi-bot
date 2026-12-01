#!/bin/sh
# Builds and deploys one environment: `npm run deploy -- staging|prod`. CI runs it after
# writing that environment's secrets to .dev.vars.<env>. VERSION names the deploy: CI sets
# it to the Release's tag for prod, and it defaults to the commit's short SHA.
set -eu

env="${1:-}"
case "$env" in
  staging | prod) ;;
  *)
    echo 'Usage: npm run deploy -- staging|prod' >&2
    exit 1
    ;;
esac

version="${VERSION:-$(git rev-parse --short HEAD)}"
message="$(git log -1 --format=%s | cut -c1-100)"

CLOUDFLARE_ENV="$env" vp build
wrangler deploy --secrets-file ".dev.vars.$env" \
  --tag "$version" --message "$message" --var "VERSION:$version"
