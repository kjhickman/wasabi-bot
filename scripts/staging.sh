#!/bin/sh
# Starts, stops or shows Staging's Gateway: `npm run staging -- start|stop|status`.
# Reads GATEWAY_URL and GATEWAY_CONTROL_TOKEN from .env.staging.
set -eu

action="${1:-status}"
case "$action" in
  start | stop) method=POST ;;
  status) method=GET ;;
  *)
    echo 'Usage: npm run staging -- start|stop|status' >&2
    exit 1
    ;;
esac

. ./.env.staging
curl -sS --fail-with-body --max-time 10 -X "$method" \
  -H "Authorization: Bearer $GATEWAY_CONTROL_TOKEN" "$GATEWAY_URL/gateway/$action"
echo
