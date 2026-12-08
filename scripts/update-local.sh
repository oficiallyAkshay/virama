#!/bin/bash
# Copies this checkout's committed HEAD to ~/.virama/app and restarts the launchd job.
# Stopping the job first makes Virama resume every run it paused.
set -euo pipefail
label="${VIRAMA_LABEL:-dev.virama}"
app="$HOME/.virama/app"
test -z "$(git status --porcelain -- src bin)" || { echo "commit src/ and bin/ first" >&2; exit 1; }
node --test >/dev/null
tmp="$(mktemp -d)"
git archive HEAD | tar -x -C "$tmp"
git rev-parse --short HEAD > "$tmp/COMMIT"
# The always-on job needs no packages; `virama watch` needs Ink, installed from the pinned lockfile.
if [ -f "$tmp/package-lock.json" ]; then (cd "$tmp" && npm ci --omit=dev --ignore-scripts --no-audit --no-fund >/dev/null); fi
rm -rf "$app.old"; [ -d "$app" ] && mv "$app" "$app.old"
mv "$tmp" "$app"
# Rewrites the launchd job and the `virama` link on the PATH, so anyone can type `virama watch`.
node "$app/bin/virama.mjs" install-agent --config "$HOME/.virama/config.json" >/dev/null
launchctl kickstart -k "gui/$(id -u)/$label"
echo "[$(date -u +%FT%TZ)] running $(cat "$app/COMMIT")"
