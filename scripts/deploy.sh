#!/bin/sh
set -eu

env="${1:-}"
case "$env" in
  staging | prod) ;;
  *)
    echo 'Usage: npm run deploy -- staging|prod' >&2
    exit 1
    ;;
esac

if [ -n "$(git status --porcelain -- voice)" ]; then
  echo 'Commit voice/ before deploying: the radio image is named after the committed voice/ tree.' >&2
  exit 1
fi

version="${VERSION:-$(git rev-parse --short HEAD)}"
message="$(git log -1 --format=%s | cut -c1-100)"
voice_tree="$(git rev-parse HEAD:voice)"
radio_image="radio-player:$voice_tree"

pushed_radio_images="$(wrangler containers images list --filter '/radio-player$' --json)"
case "$pushed_radio_images" in
  *"\"$voice_tree\""*) echo "Reusing $radio_image" ;;
  *) wrangler containers build voice --tag "$radio_image" --push ;;
esac

CLOUDFLARE_ENV="$env" vp build
node -e '
const fs = require("node:fs");
const [file, image] = process.argv.slice(1);
const config = JSON.parse(fs.readFileSync(file, "utf8"));
const radio = config.containers.find((container) => container.class_name === "RadioPlayer");
radio.image = image;
delete radio.image_build_context;
fs.writeFileSync(file, JSON.stringify(config));
' dist/discord_bot/wrangler.json "registry.cloudflare.com/$radio_image"
wrangler deploy --secrets-file ".dev.vars.$env" \
  --tag "$version" --message "$message" --var "VERSION:$version"
