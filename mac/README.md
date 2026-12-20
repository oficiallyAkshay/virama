# Virama for Mac

A menu bar app for the Virama engine, built to the approved design in [`design/`](design/). One icon covers
Virama (the Load tab) and Trash Panda (the Disk tab).

It talks to the engine only through the `virama` command and the files in `~/.virama/` (`live.json`,
`paused.json`, `log.jsonl`, `update.json`), and reads Trash Panda's files in `~/.trash-panda/`. It reads them
every 3 seconds. Every change goes through the command, and the app reads the result back. The app carries
the engine; its setup copies it to `~/.virama/app` and loads the always-on job. It needs Node 22 or later.

## Targets

| Target | What it holds |
|---|---|
| `ViramaCore` | what each screen says, worked out from the files; Foundation only |
| `ViramaViews` | the SwiftUI screens and the setup scenes |
| `Virama` | the menu bar app |
| `virama-spotlight-helper` | the launch daemon "Virama: Exclude code folders from Spotlight", copied into the app as `Contents/MacOS/Virama - Exclude code folders from Spotlight` and registered with SMAppService from `Contents/Library/LaunchDaemons/io.github.virama.spotlight.plist` |
| `virama-pictures` | renders every setup page and panel state to PNG |
| `TrashPandaCore` | Trash Panda's records and rules, copied unchanged from its repository (MIT) |

No package dependencies. Tests use Swift Testing.

## Build

```
swift build --package-path mac
swift test --package-path mac
bash mac/bundle.sh                                           # mac/.build/bundle/Virama.app, signed ad hoc
swift run --package-path mac virama-pictures mac/design /tmp/virama-pictures
```

The release workflow (`.github/workflows/app-release.yml`) signs the helper, then the app, notarizes and publishes `Virama.dmg`.
The helper and the app each accept the other only when both carry the same Developer ID team, so in an ad hoc build the helper
takes no call: test the Spotlight helper with a signed build, and the guided way (no helper) with any build.
