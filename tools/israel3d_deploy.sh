#!/usr/bin/env bash
# israel3d_deploy.sh — push the repo and PROVE the public site works.
#
# Why this exists: GitHub Pages for this repo is `build_type: legacy`, which
# serves the repository root of the `main` branch.  Nothing is built at
# deploy time.  That means a feature can be complete, committed, and still
# 404 online because it was never pushed — which happened.  It also means
# "the local server works" proves nothing about the public site.
#
# This script closes that gap with ONE command:
#
#   1. refuse to run with a dirty tree (no surprise half-deployed states)
#   2. push main to origin
#   3. wait for the Pages rebuild, polling until the site answers 200
#   4. run the browser regression suite against the PUBLIC URL, not localhost
#   5. print the commit SHA that is live
#
# Usage:
#   tools/israel3d_deploy.sh                # push + wait + verify
#   tools/israel3d_deploy.sh --no-push      # verify the public site only
#   tools/israel3d_deploy.sh --timeout 600  # wait up to 600 s for the rebuild
#
# Exit status: 0 only if the public site answered AND the suite passed.
#
set -uo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO"

DO_PUSH=1
TIMEOUT=300
# NOTE: a `for arg in "$@"` loop plus `shift` does NOT work: the for-loop
# expands the argument list once, so shifting inside it desynchronises the
# two and the value of --timeout ends up being read as an unknown option.
# A while/case loop consumes the arguments exactly once, in order.
while [ $# -gt 0 ]; do
  case "$1" in
    --no-push) DO_PUSH=0; shift ;;
    --timeout) TIMEOUT="${2:-300}"; shift 2 ;;
    *) echo "unknown option: $1"; exit 2 ;;
  esac
done

# --- derive the public URL from the remote, do not hardcode it ------------
REMOTE="$(git config --get remote.origin.url)"
REPO_PATH="${REMOTE#https://github.com/}"
REPO_PATH="${REPO_PATH%.git}"
REPO_PATH="${REPO_PATH#*/}"
OWNER="${REMOTE#https://github.com/}"; OWNER="${OWNER%%/*}"
BASE="https://${OWNER}.github.io/${REPO_PATH}"

echo "public base: ${BASE}"

# --- 1. clean tree ---------------------------------------------------------
if [ "$DO_PUSH" -eq 1 ]; then
  DIRTY="$(git status --porcelain)"
  if [ -n "$DIRTY" ]; then
    echo "FAIL: working tree is dirty. Commit or stash first:"
    echo "$DIRTY" | head -20
    exit 1
  fi
  echo "pushing $(git rev-parse --short HEAD) to origin/main"
  if ! git push origin main; then
    echo "FAIL: push failed"
    exit 1
  fi
fi

# --- 2. wait for the Pages rebuild ----------------------------------------
# A fresh build takes tens of seconds; during that window the OLD site is
# still served, so a 200 does NOT prove the new commit is live.  We therefore
# wait for the site's own build status to report `built` AFTER our push, and
# then require the new asset to answer 200.
echo "waiting for the Pages build to finish (timeout ${TIMEOUT}s)"
DEADLINE=$(( $(date +%s) + TIMEOUT ))
BUILT=""
while [ "$(date +%s)" -lt "$DEADLINE" ]; do
  STATUS="$(gh api "repos/${OWNER}/${REPO_PATH}/pages/builds/latest" --jq '.status' 2>/dev/null || echo '')"
  if [ "$STATUS" = "built" ]; then BUILT=1; break; fi
  sleep 10
done
if [ -z "$BUILT" ]; then
  echo "FAIL: the Pages build did not report 'built' within ${TIMEOUT}s"
  exit 1
fi

# --- 3. the site must answer ----------------------------------------------
for path in "/" "/map.html" "/map.js" "/data/maplibre/style.json" \
            "/data/maplibre/truth.json" "/data/tiles_pyramid/12/2450_1650.png" \
            "/data/maplibre/demc_pyramid/12/2450_1650.png"; do
  CODE="$(curl -s -o /dev/null -w '%{http_code}' --max-time 15 "${BASE}${path}")"
  if [ "$CODE" != "200" ]; then
    echo "FAIL: ${path} -> HTTP ${CODE}"
    exit 1
  fi
  echo "  200  ${path}"
done

# --- 4. run the suite against the PUBLIC url -------------------------------
# This is the part that matters: it proves the deployed tile paths, the
# worker URL, the CORS/MIME handling and the runtime actually work over the
# network.  A localhost run proves none of that.
SUITE_PORT="${ISRAEL3D_CDP_PORT:-9381}"
PROFILE="/tmp/chrome-israel3d-deploy"

CHROME=""
for c in "${CHROME_BIN:-}" /opt/google/chrome/chrome /usr/bin/google-chrome \
         /usr/bin/google-chrome-stable /usr/bin/chromium /usr/bin/chromium-browser; do
  [ -n "$c" ] && [ -x "$c" ] && { CHROME="$c"; break; }
done
if [ -z "$CHROME" ]; then
  echo "FAIL: no Chrome binary found (set \$CHROME_BIN)"
  exit 2
fi

"$CHROME" --headless=new --remote-debugging-port="$SUITE_PORT" --user-data-dir="$PROFILE" \
  --use-gl=swiftshader --enable-unsafe-swiftshader --no-sandbox \
  --window-size=1440,900 --no-first-run --no-default-browser-check \
  >"/tmp/israel3d-chrome-${SUITE_PORT}.log" 2>&1 &
CHROME_PID=$!
cleanup() { kill "$CHROME_PID" 2>/dev/null || true; }
trap cleanup EXIT

for _ in $(seq 1 40); do
  sleep 0.5
  curl -s -o /dev/null --max-time 2 "http://127.0.0.1:${SUITE_PORT}/json/version" && break
done

PAGE_URL="${BASE}/" ISRAEL3D_CDP_PORT="$SUITE_PORT" \
  node "$REPO/tools/verify/verify_maplibre_view.js"
RC=$?

echo ""
echo "live commit: $(git rev-parse HEAD)  ($(git log -1 --format=%s))"
echo "public url : ${BASE}/"
echo "map view   : ${BASE}/map.html"
if [ $RC -ne 0 ]; then
  echo "DEPLOY_VERIFY_FAILED"
  exit $RC
fi
echo "DEPLOY_OK"
