# Anonymous counts

Virama can send one anonymous event a day. It is off until you turn it on, and while it is off nothing is
sent. The code is `src/metrics.mjs`; a test compares it with the field list on this page.

## Turn it on or off

- The Mac app's setup asks once. The default is no.
- `virama config metrics on` turns it on. The Mac app changes the same setting.
- `virama config metrics off` turns it off. Nothing more is sent, and the install id is deleted.
- `virama config metrics` says whether it is on, and shows the install id.

The choice is `metrics` in your settings file. A missing file means off. A watch-only run sends nothing.

## What is sent

One JSON `POST` over HTTPS to PostHog Cloud (US), `https://us.i.posthog.com/i/v0/e/`: `{api_key, batch}`,
with one entry `{event, distinct_id, timestamp, properties}`. A process of its own sends it, with a timeout
of 3 seconds, so no check waits for it. That process reads the setting again before it sends. A send that
fails is dropped and never tried again.

### Properties on every event

| Property | Value |
|---|---|
| `product` | `virama` |
| `schema_version` | `1` |
| `$process_person_profile` | `false`: PostHog builds no person profile |
| `$geoip_disable` | `true`: PostHog looks up no location |

### `daily_report`

At most once a day. The three counts cover the last 24 hours.

| Property | Value |
|---|---|
| `version` | the Virama version |
| `macos` | the macOS version |
| `runs_held` | how many runs Virama paused |
| `hot_spells` | how many times the Mac turned hot |
| `busy_minutes` | how many minutes it was hot |
| `high_mark_pct` | the CPU mark that counts as hot |
| `low_mark_pct` | the CPU mark that counts as cool |
| `auto_update_on` | whether automatic updates are on |
| `trash_panda_on` | whether Virama starts Trash Panda cleanups |
| `file_watcher_restart_on` | whether the fseventsd restart is on |
| `end_orphans_on` | whether runs whose session has gone are ended |
| `app_installed` | whether the Mac app is in an Applications folder |

A value that is not known, or is not of the kind listed, is left out.

### Never sent

A path, a folder or run name, a command, a process, a file, code, an error message, an account or an email
address.

## The id

`distinct_id` is a random UUID made on your Mac at the first send and kept in `~/.virama/metrics-id`. It
names nobody by itself. Turning counts off deletes it; turning them on again makes a new one that nothing
links to the old one. PostHog's servers see the connection's IP address while they handle the request.

## Deletion requests

To ask for your events to be deleted, open an issue in this repository with your install id. Read it with
`virama config metrics` before you turn counts off, because off deletes it from your Mac. The maintainer
deletes the events with that id and replies within 30 days.
