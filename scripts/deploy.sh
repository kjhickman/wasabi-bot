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

radio_digest="$(
  wrangler containers registries credentials registry.cloudflare.com --pull --json |
    node -e '
const fs = require("node:fs");
const [repo, tag] = process.argv.slice(1);
const { account_id, registry_host, username, password } = JSON.parse(fs.readFileSync(0, "utf8"));
const host = registry_host || "registry.cloudflare.com";
const auth = Buffer.from(`${username || "v1"}:${password}`).toString("base64");
fetch(`https://${host}/v2/${account_id}/${repo}/manifests/${tag}`, {
  method: "HEAD",
  headers: {
    Authorization: `Basic ${auth}`,
    Accept: [
      "application/vnd.oci.image.manifest.v1+json",
      "application/vnd.docker.distribution.manifest.v2+json",
    ].join(", "),
  },
}).then((res) => {
  if (!res.ok) throw new Error(`Registry lookup failed (${res.status}) for ${repo}:${tag}`);
  const digest = res.headers.get("docker-content-digest");
  if (!/^sha256:[a-f0-9]{64}$/.test(digest ?? "")) {
    throw new Error(`Invalid manifest digest for ${repo}:${tag}: ${digest}`);
  }
  process.stdout.write(`${host}/${account_id}/${repo}@${digest}`);
}).catch((error) => {
  console.error(error.message);
  process.exit(1);
});
' radio-player "$voice_tree"
)"

CLOUDFLARE_ENV="$env" vp build
node -e '
const fs = require("node:fs");
const [file, tagImage, digestImage] = process.argv.slice(1);
const config = JSON.parse(fs.readFileSync(file, "utf8"));
const radio = config.containers.find((container) => container.class_name === "Radio");
radio.images.radio = { image: digestImage };
const radioPlayer = config.containers.find((container) => container.class_name === "RadioPlayer");
if (radioPlayer) {
  radioPlayer.image = tagImage;
  delete radioPlayer.image_build_context;
}
fs.writeFileSync(file, JSON.stringify(config));
' dist/discord_bot/wrangler.json "registry.cloudflare.com/$radio_image" "$radio_digest"
wrangler deploy --secrets-file ".dev.vars.$env" \
  --tag "$version" --message "$message" --var "VERSION:$version"
