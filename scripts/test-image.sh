#!/usr/bin/env bash
# The hosted image, checked the way Fly would run it. Needs a running Docker daemon. Builds the image, then checks:
# no tests, docs, packages or .env inside, and no scripts but the operator script; a misconfigured container exits 1
# with its problems; a configured one serves the allowlisted routes only, as the node user, with the server itself as
# PID 1, and owner-only files on the volume; the operator script runs in it.
# Usage: scripts/test-image.sh [host-port]   (default 18080; nothing is pushed or deployed)
set -u
PORT="${1:-18080}"
cd "$(dirname "$0")/.."
TAG="align-hosted:local-test"
NAME="align-image-test-$$"
VOL="align-image-test-$$"
fails=0
ok() { if [ "$1" = 0 ]; then echo "PASS  $2"; else echo "FAIL  $2${3:+  -> $3}"; fails=$((fails + 1)); fi; }
cleanup() { docker rm -f "$NAME" "$NAME-bad" >/dev/null 2>&1; docker volume rm -f "$VOL" >/dev/null 2>&1; }
trap cleanup EXIT

# What must never be in the image: these top-level names in /app, and a .env file at ANY depth. find prints absolute
# paths (/app/lib/.env.local), so the .env rule matches the last path segment, not the whole line (Sean's #6 review).
forbidden() { # forbidden <ls -A /app listing> <find output>: exit 0 if anything forbidden is present
  printf '%s\n' "$1" | grep -qxE 'data|packages|test|docs|\.env(\..*)?' || printf '%s\n' "$2" | grep -qE '(^|/)\.env(\.[^/]*)?$'
}
# scripts/ and lib/ hold only the operator script and its five imports (lib/v2/core.mts, lib/v2/excerpt-retention.mts,
# lib/v2/metrics-core.mts, lib/v2/retention-core.mts, lib/v2/v3-relay-retention.mts).
OPERATOR_FILES=$'/app/lib/v2/core.mts\n/app/lib/v2/excerpt-retention.mts\n/app/lib/v2/metrics-core.mts\n/app/lib/v2/retention-core.mts\n/app/lib/v2/v3-relay-retention.mts\n/app/scripts/align-admin.mjs'
# The matcher itself, without Docker: a nested .env must be caught, a clean image must not be.
forbidden "package.json" "/app/lib/.env.local"; ok $? "matcher: a nested /app/lib/.env.local is caught"
forbidden "package.json" "/srv/x/.env"; ok $? "matcher: a nested /srv/x/.env is caught"
forbidden $'package.json\n.env.production' ""; ok $? "matcher: a top-level .env.production is caught"
! forbidden $'package.json\nnode_modules\npublic' $'/app/lib/env.ts\n/app/.envrc-not'; ok $? "matcher: a clean listing passes (env.ts and .envrc-not are not .env files)"

docker info >/dev/null 2>&1 || { echo "test-image: no Docker daemon"; [ $fails = 0 ] && echo "test-image: matcher checks passed"; exit 2; }
COMMIT="$(git rev-parse HEAD)"
docker build -q --build-arg ALIGN_BUILD_COMMIT="$COMMIT" -t "$TAG" . >/dev/null || { echo "FAIL  docker build"; exit 1; }
echo "PASS  docker build"

listing="$(docker run --rm --entrypoint sh "$TAG" -c 'ls -A /app')"
envs="$(docker run --rm --entrypoint sh "$TAG" -c 'find / \( -name ".env" -o -name ".env.*" \) -not -path "/proc/*" -not -path "/sys/*" -not -path "*/node_modules/*" 2>/dev/null')"
forbidden "$listing" "$envs"; nobad=$?
# The listing must be real (it names package.json), or "none of these names" would pass on an empty listing.
printf '%s\n' "$listing" | grep -qx 'package.json' && [ "$nobad" -ne 0 ]; ok $? "the image has no data/, packages/, test/, docs/ or .env at any depth" "$(echo "$listing $envs" | tr '\n' ' ')"

extra="$(docker run --rm --entrypoint sh "$TAG" -c 'find /app/scripts /app/lib -type f 2>/dev/null | LC_ALL=C sort')"
[ "$extra" = "$OPERATOR_FILES" ]; ok $? "scripts/ and lib/ hold only the operator script and its five .mts imports" "$(echo "$extra" | tr '\n' ' ')"

docker run --name "$NAME-bad" "$TAG" >/dev/null 2>&1
code="$(docker inspect -f '{{.State.ExitCode}}' "$NAME-bad")"
docker logs "$NAME-bad" 2>&1 | grep -q "HOSTED=1 refused to start"; refused=$?
[ "$code" = 1 ] && [ $refused = 0 ]; ok $? "a misconfigured container exits 1 and lists its problems" "exit=$code"

docker volume create "$VOL" >/dev/null
docker run -d --name "$NAME" -p "127.0.0.1:$PORT:8080" -v "$VOL:/data" \
  -e ALIGN_HOSTS=align.test -e ALIGN_PUBLIC_ORIGIN=https://align.test \
  -e ALIGN_SECRET="$(openssl rand -hex 24)" -e BETTER_AUTH_SECRET="$(openssl rand -hex 24)" \
  -e GITHUB_CLIENT_ID=image-test-id -e GITHUB_CLIENT_SECRET=image-test-secret \
  -e ALIGN_V3_RELAY=1 -e ALIGN_SCHEMA_MAX=40 \
  "$TAG" >/dev/null
EDGE=(-H 'host: align.test' -H 'x-forwarded-proto: https' -H 'fly-client-ip: 192.0.2.1')
B="http://127.0.0.1:$PORT"
st() { curl -s -o /dev/null -w '%{http_code}' "$@"; }
for _ in $(seq 1 60); do [ "$(st "${EDGE[@]}" "$B/api/v2/health")" = 200 ] && break; sleep 0.5; done

[ "$(st "${EDGE[@]}" "$B/api/v2/health")" = 200 ]; ok $? "configured: the server answers (/api/v2/health)"
curl -s "${EDGE[@]}" "$B/api/v2/health" | grep -q "\"commit\":\"$COMMIT\""; ok $? "health names the commit the image was built from"
[ "$(st -H 'host: evil.example' -H 'x-forwarded-proto: https' -H 'fly-client-ip: 192.0.2.1' "$B/api/v2/health")" = 421 ]; ok $? "a wrong Host -> 421"
[ "$(st -H 'host: align.test' -H 'x-forwarded-proto: http' -H 'fly-client-ip: 192.0.2.1' "$B/api/v2/health")" = 403 ]; ok $? "plain http -> 403"
[ "$(st -H 'host: align.test' -H 'x-forwarded-proto: https' "$B/api/v2/health")" = 403 ]; ok $? "no Fly-Client-IP -> 403"
[ "$(st "${EDGE[@]}" "$B/")" = 200 ]; ok $? "GET / -> 200 (public landing page)"
loc="$(curl -s -o /dev/null -w '%{http_code} %{redirect_url}' "${EDGE[@]}" "$B/new")"
[ "$loc" = "307 https://align.test/app" ]; ok $? "GET /new -> 307 to https://align.test/app" "$loc"
[ "$(st "${EDGE[@]}" "$B/app/sign-in")" = 200 ]; ok $? "the sign-in page is served"
[ "$(st "${EDGE[@]}" "$B/app/h/nonexistent-token")" = 200 ]; ok $? "ALIGN_V3_RELAY=1: /app/h/<token> handoff route is served (200)"
schema_ver="$(docker exec -u node "$NAME" node -e 'const { DatabaseSync } = require("node:sqlite"); const db = new DatabaseSync("/data/v2/align.sqlite", { readOnly: true }); console.log(db.prepare("PRAGMA user_version").get().user_version); db.close();' 2>&1)"
[ "$schema_ver" = 40 ]; ok $? "ALIGN_V3_RELAY=1 + ALIGN_SCHEMA_MAX=40: database migrated to schema 40" "user_version=$schema_ver"
# The trust pages are built from docs/trust in the build stage; the runtime image has no docs/ and still serves them.
trust="$(st "${EDGE[@]}" "$B/privacy") $(st "${EDGE[@]}" "$B/trust") $(st "${EDGE[@]}" "$B/trust/security")"
[ "$trust" = "200 200 404" ]; ok $? "/privacy and /trust are served from the build (nothing under /trust)" "$trust"
closed="$(for p in /setup /w/x /api/state /api/session /api/sessions/events /api/workspaces/config /api/directives; do st "${EDGE[@]}" "$B$p"; echo; done | sort -u | tr '\n' ' ')"
[ "$closed" = "404 " ]; ok $? "paths outside the allowlist (the retired v1 routes among them) -> 404" "$closed"
# Connected AI apps: the MCP endpoint asks for Align's OAuth sign-in, and the OAuth metadata names this host.
mcp="$(curl -s -o /dev/null -D - "${EDGE[@]}" -X POST "$B/api/mcp" | tr -d '\r' | grep -i '^www-authenticate:')"
echo "$mcp" | grep -q 'resource_metadata="https://align.test/.well-known/oauth-protected-resource/api/mcp"'; ok $? "MCP without a token -> 401 pointing at the OAuth metadata" "$mcp"
curl -s "${EDGE[@]}" "$B/.well-known/oauth-authorization-server" | grep -q '"issuer":"https://align.test"'; ok $? "the OAuth server metadata is served, issuer https://align.test"

proc="$(docker exec "$NAME" sh -c 'grep -m1 "^Name" /proc/1/status | cut -f2; grep -m1 "^Uid" /proc/1/status | cut -f2')"
echo "$proc" | head -1 | grep -q '^next-server' && [ "$(echo "$proc" | tail -1)" = 1000 ]; ok $? "PID 1 is the server itself, as the node user (uid 1000)" "$(echo "$proc" | tr '\n' ' ')"
modes="$(docker exec "$NAME" sh -c 'stat -c "%a %U" /data/.pid')"
[ "$modes" = "600 node" ]; ok $? "the pid file is on the volume, 0600, owned by node" "$modes"

admin="$(docker exec -u node "$NAME" node scripts/align-admin.mjs workspaces list 2>&1)"
[ "$admin" = "(none)" ]; ok $? "the operator script runs in the container (workspaces list on the empty volume)" "$admin"
ret="$(docker exec -u node "$NAME" node scripts/align-admin.mjs retention run --dry-run 2>&1)"
echo "$ret" | head -1 | grep -q '^Would (as of '; ok $? "the operator script's retention run --dry-run runs in the container" "$ret"
rep="$(docker exec -u node "$NAME" node scripts/align-admin.mjs report --json 2>&1)"
echo "$rep" | grep -q '"funnel"'; ok $? "the operator script's report runs in the container" "$rep"

echo
[ $fails = 0 ] && echo "test-image: all checks passed" || echo "test-image: $fails check(s) failed"
[ $fails = 0 ]
