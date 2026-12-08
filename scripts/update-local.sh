#!/bin/bash
# Installs this checkout's committed HEAD to ~/.virama/app and reloads the launchd job:
# the copy is tested where it will run, before it replaces anything, and the job is reloaded from the
# job file install-agent rewrites. Stopping the old job makes Virama resume every run it paused.
# When the new copy writes no live.json within 30 seconds, the old copy and its job come back.
set -euo pipefail
label="${VIRAMA_LABEL:-dev.virama}"
app="$HOME/.virama/app"
live="$HOME/.virama/live.json"
job="$HOME/Library/LaunchAgents/$label.plist"
domain="gui/$(id -u)"
test -z "$(git status --porcelain --untracked-files=no)" || { echo "commit your changes first" >&2; exit 1; }
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
git archive HEAD | tar -x -C "$tmp"
git rev-parse --short HEAD > "$tmp/COMMIT"
# The always-on job needs no packages; `virama watch` and the tests need Ink, installed from the pinned lockfile.
(cd "$tmp" && npm ci --omit=dev --ignore-scripts --no-audit --no-fund >/dev/null)
# The tests run on the copy that will be installed, so a file left out of the commit fails here.
(cd "$tmp" && node --test >/dev/null) || { echo "tests failed on the copy to install; nothing changed" >&2; exit 1; }

reload() {
	launchctl bootout "$domain/$label" 2>/dev/null || true # not loaded is fine
	launchctl bootstrap "$domain" "$job"
}
fresh_since() {
	local since="$1" i
	for i in $(seq 30); do
		[ -f "$live" ] && [ "$(stat -f %m "$live")" -ge "$since" ] && return 0
		sleep 1
	done
	return 1
}

saved_job=""
[ -f "$job" ] && saved_job="$(cat "$job")"
rm -rf "$app.old"
[ -d "$app" ] && mv "$app" "$app.old"
mv "$tmp" "$app"
# Rewrites the launchd job and the `virama` link on the PATH, so anyone can type `virama watch`.
node "$app/bin/virama.mjs" install-agent --config "$HOME/.virama/config.json" >/dev/null
since="$(date +%s)"
if reload && fresh_since "$since"; then
	echo "[$(date -u +%FT%TZ)] running $(cat "$app/COMMIT")"
	exit 0
fi
echo "the new copy wrote no live.json within 30 seconds; putting the old copy back" >&2
if [ -d "$app.old" ]; then
	rm -rf "$app"
	mv "$app.old" "$app"
	[ -n "$saved_job" ] && printf '%s\n' "$saved_job" > "$job"
	reload || true
fi
exit 1
