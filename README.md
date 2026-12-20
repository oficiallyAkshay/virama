# Virama

**Load balancing for the agents on your Mac.**

<img src="assets/logo-128.png" width="128" height="128" alt="Virama: a stop sign on a tortoise-shell patch">

Many agent sessions start test runs at once, and the Mac redlines.

Virama notices the pile-up and takes four steps, one at a time, until the pressure clears: it ends dead work, quits apps you list, lowers bulk work, then pauses it. When the Mac is cool again, it resumes every paused run on its own.

- **A short list of what it acts on.** Runs that match your `bulk` list, apps you list, leftover test runs and idle tool server copies. Everything else is left alone.
- **Never your sessions, model work or virtual machines.** Your never-touch list and a built-in one protect them. List your servers there too: with `endOrphans` on, [a detached server can be ended](#what-it-does).
- **Whole runs.** A run is paused and resumed together, with every process under it.
- **A restart resumes everything first.** Each pause is written down before it happens.

It is not a process monitor with graphs, a Mac cleaner, or a disk cleaner. For orphaned processes, use zclean; for leftovers on disk, use trash-panda.

Install: add the `virama` package globally with npm. Copy a file from [`examples/`](examples/) to `virama.json` and set `nodePath` in it to the full path of Node 22 or later. Then run `virama install-agent --config virama.json` and load the job as it tells you. To update this install, run `npm install --global virama@latest`, then `launchctl kickstart -k gui/$(id -u)/dev.virama` to restart the job; `virama update` does not change a folder npm manages.

There is also a menu bar app for Mac, which sets Virama up and shows what it holds. It lives in [`mac/`](mac/).

## What it does

Every second it reads CPU use and macOS's own memory pressure level, and it takes at most one step every `actSec` (10 seconds by default). When CPU holds at the high mark (90% by default) for 30 seconds, or memory pressure turns yellow or red for 30 seconds, it takes one step at a time, in order, until the pressure clears:

1. **End dead work**: bulk runs whose parent session has gone (opt-in), or a cleanup tool you name.
2. **Quit listed apps**: only apps you list, asked to quit politely.
3. **Lower bulk work**: lowest priority, on the efficiency cores.
4. **Pause bulk work**: the newest run, whole, with every process under it.

When CPU stays under the low mark (70% by default) for 30 seconds and memory is green (for 2 minutes after yellow or red, `memCoolSec`), it resumes one paused run every `actSec`, oldest first.

A paused process keeps its memory, so under memory pressure only steps 1 and 2 help, and the steps stop there.

**Orphaned runs and your servers (opt-in).** With `endOrphans` on, a dev server can be ended. Say a script or an agent's shell starts an npm dev script in the background and then exits, and the server runs the TypeScript compiler in watch mode. That compiler matches the example `bulk` lists, so Virama ends the whole tree, the server included, once it is `orphanGraceSec` old (120 seconds by default). This happens whether the Mac is hot or cool. A server that leads its own process group (one in tmux, for example) is kept, unless the process launchd adopted matches `bulk` itself. To keep a server, add its command to `neverTouch`, e.g. `"(^|/)npm run dev( |$)"`, or set `endOrphans` to `false`.

**Leftover test runs.** While memory is the hot cause, Virama also ends `node --test` runs left behind by Claude Code sessions that have ended: at once when memory becomes the cause, then every `endLeftoverTestsEverySec` (300 by default) while it stays the cause. It ends the test run and every process below it, never the shell above it. A Claude Code session puts its process number (`CLAUDE_PID`) and its session id (`CLAUDE_CODE_SESSION_ID`) into the environment of everything it starts. A run is ended only when all of these hold:

- the run and each process above it, up to launchd, show both marks, all with the same session id;
- that session's process no longer runs, and no other live process shows the session id in its environment or command line;
- every process above the run is a shell or part of a bulk run, and the top one is adopted by launchd and is not a launchd job;
- nothing in the run or above it matches your never-touch list or is an agent session.

Everything else is kept: a run you started yourself, one in tmux, one under a service, one whose marks are missing, unreadable or name two sessions. Just before the stop, and again just before a force-end, Virama reads the process table and the marks again and keeps any run whose session came back; marks it cannot read then end nothing. Each stop goes only to a process with the same number and start time that was checked; one still running after `orphanKillSec` is force-ended only if memory is still the cause. The log line counts the processes kept this way in `keptOnRecheck`. A dry run ends nothing; set `endLeftoverTests` to `false` to turn it off. The log line `end-leftover-tests` gives the memory freed (`freedMemMb`) and why it kept the rest. Two limits: a resumed session whose new process does not show its session id can lose its old test run; and with an empty `bulk` list, the lever keeps every run that has a program other than a shell above it (a test runner such as an npm test script counts only when it is in your bulk list).

**What the hot report shows.** Each `hot-report` line names the bulk runs and the programs holding the most CPU and the most memory. It also gives the memory of macOS's file-event service (`fseventsdMb`), and each tool server program running in `toolServerCopiesWarn` (6) or more copies: its copies, their total memory and how many never connected. A tool server is a program an agent session starts, directly or through `npx`; a copy older than 2 minutes with no socket or pipe to any process but its own session counts as never connected. Memory here is what `top` shows, compressed memory included, read once a minute beside the checks. `virama watch` shows the same lines, and a line each time the list of tool servers in many copies changes.

**Memory-hot spells.** Each time memory pressure turns yellow or red for the hold time and then green again for `memCoolSec` (2 minutes by default; a shorter green dip stays inside the spell), Virama writes one `memory-spell` line: its `start` (the first yellow or red reading), its `end` (the first green reading), `lengthSec`, the memory its levers freed (`freedMemMb`) and `byHand`, the count of `virama lower`, `pause`, `resume` and `resume-all` commands run during it. A spell already hot when Virama starts is marked `openAtStart`. At start and then once a day, a `memory-spell-check` line reads the spell lines of the last 7 days: `ok` is true when every one ended within 5 minutes with no hand command. `logFrom` gives the oldest line the log still holds. A process someone ends outside Virama is not seen.

**Sweep records.** Every sweep is recorded. Each leftover-test pass, idle-tool-server pass, step-1 orphan pass and fseventsd restart writes its own line, also when it ends nothing. The orphan sweep that runs every `actSec` writes a line only when it ends something, and each minute's `reading` line counts the sweeps since the last one in `orphanSweeps`. At start and then once a day, a `sweep-day` line reads the last 24 hours back from the log: `sweeps` and `freedMemMb` for each class (`orphans`, `leftoverTests`, `idleToolServers`, `fseventsd`), `hotMin`, the minutes the verdict was hot, and `logFrom`, the oldest line the log still holds.

**Idle tool server copies.** Once a minute while CPU or memory is hot, Virama ends tool server copies that sit idle. A copy is ended only when all of these hold:

- it is over 10 minutes old;
- neither it nor any process under it holds a network connection, or a pipe or local socket to anything outside it and its session;
- another copy with the same command line does hold one, so a server that works only through its session is never ended;
- nothing in the copy, or in the `npx` above it, matches your never-touch list or is an agent session.

Only the copy and the processes under it are stopped, never the session. The session loses that tool until it starts the server again. The check sees connections open at that moment, so a copy that connected earlier and closed the connection counts as idle. Each pass writes one `end-idle-tool-servers` line, `none idle` when it ends nothing; it gives the memory freed (`freedMemMb`). A dry run ends nothing; set `endIdleToolServers` to `false` to turn it off.

**Per-kind run cap (opt-in).** Set `kindCaps` to map a bulk pattern to the most runs of that kind left running at once, e.g. `{"(^|/)claude plugin test( |$)": 1}`. A run's kind is the first bulk pattern it matches. Every `actSec`, hot or not, Virama pauses the newest extras of a kind over its cap, and resumes the oldest capped run, one at a time, when the kind has room, never while hot. Never-touch and lower-only runs count toward the cap but are never paused. The cap reads git folders the way the pause step does. A hold of a kind that is no longer in `kindCaps` is freed.

**Disk cleanups with trash-panda (opt-in).** Set `runTrashPanda` to `true` and Virama starts one trash-panda cleanup at a time: when free disk space is under trash-panda's low mark, when its schedule is due, and, with `trashPandaWhenMemoryHot` (on by default), a worktrees-only cleanup when memory pressure holds for the hold time (at once, then at most every 5 minutes). Hot CPU alone starts none. The marks, the schedule and both switches are read from trash-panda's own `~/.trash-panda/live.json`; Virama never copies or changes them. It starts the copy trash-panda's setup saved, else a copy in Virama's own `node_modules` when there is one, always with `run --by virama`, and after any start it waits at least 60 seconds before the next. While it runs, the always-on job writes `~/.trash-panda/in-charge.json` every check, so trash-panda's own triggers wait; when Virama stops or the setting is off, the signal goes old and they work again. A `deadWorkCommand` that would start trash-panda is skipped with a warning. Virama itself deletes nothing.

**Your scripts (opt-in).** Set any of `onHot`, `onCPUHot`, `onRAMHot`, `onCold`, `onCPUCold` and `onRAMCold` to a command list, e.g. `["/path/to/quiet-mode.sh"]`. CPU turns hot at the high mark and cold under the low mark; memory turns hot at pressure yellow or red and cold at green. Each change counts only after the hold time, as above, and memory turns cold only after `memCoolSec`. `onHot` runs when either one turns hot while the Mac was cold, and `onCold` when both are cold again. Each script runs once per change, as you, with `VIRAMA_EVENT`, `VIRAMA_CPU` and `VIRAMA_PRESSURE` set. Virama never waits for it: a script still running after `scriptTimeoutSec` is ended with every process it started. The first reading after Virama starts runs nothing. A dry run, or Virama running as root, starts no script.

**The fseventsd restart.** macOS's file-event service, fseventsd, can grow to gigabytes, mostly as compressed memory. Once a minute Virama reads its memory with `top`, which counts compressed memory. Past `fseventsdLogMb` it saves fseventsd's log lines of the last hour that name a client ("failed to send", "SLOWDOWN", "too many clients") to `fseventsd-clients.log` beside its log. Past `fseventsdRestartMb` it runs `sudo -n /usr/bin/killall fseventsd`, at most once per `fseventsdRestartMinGapSec`, and launchd starts the service again. It logs the memory before and a minute after. This needs the root rule that `virama install-agent --fseventsd-restart` installs with your password, once. Without the rule, the restart fails, is logged once, and waits for the gap. `virama watch` shows the memory, the limit and the last restart.

**Spotlight exclusions (opt-in, in the Mac app).** Spotlight indexes every change in the folders where agent sessions build and test, and its indexer takes CPU from them. Turn on "Keep code folders out of Spotlight" in the [Mac app](mac/)'s settings. One sheet shows what changes (folders are added to Spotlight's exclusions; none are removed), why, the folder list, and how to undo it, with two choices. **Update System Settings** registers the app's helper, "Virama: Exclude code folders from Spotlight", a launch daemon inside the signed app (SMAppService). macOS shows "Background Items Added", the helper appears in System Settings, General, Login Items, and macOS asks for your password or Touch ID once when you switch it on. The app then sends the folders and reads Spotlight's own list back ("5 folders excluded from Spotlight"), and adds new code folders each hour. The helper takes calls only from the Virama app signed by the same team; it adds only real folders you own under your home folder (never the home folder itself), records what it added in `/Library/Application Support/Virama/spotlight-added.plist`, logs each folder to the system log, and restarts Spotlight's server after a change. It runs no other command. **I'll move the folders myself** opens System Settings, Spotlight, Search Privacy with a small window beside it that lists the folders to drag in and ticks each one once Spotlight returns nothing from it; no password, no helper. The menu bar then warns when a new code folder is still indexed. To undo, switch the setting off, or run `virama spotlight-off`: it removes the exclusions the helper added, then the helper, and leaves no root file behind. Switching the helper off in Login Items stops it too. The folders: each git checkout up to six levels under your home folder, or the whole folder that holds it when every folder in that folder is a checkout (a worktree root, a folder of repositories), never the home folder itself; then `~/.claude`, `~/.npm` and `~/.cache`. A folder inside a folder whose name ends in `.noindex` is left out: Spotlight skips it already, with no admin rights (a `.metadata_never_index` file no longer works on current macOS). `virama spotlight-folders` prints the list. Set `spotlightExclude` to your own list of folders under your home folder instead, or to `[]` for none. The hot report shows the indexer's CPU (`indexerCpu`) either way.

## What it never does

- It acts only on runs that match your bulk list, the apps you list, test runs it proves are left over, and idle tool server copies. Everything else is left alone.
- It never ends a live session. The only processes of one it ends are idle tool server copies, as above.
- Some holders are never ended, whatever your settings: agent sessions (`claude`, `codex`, and a desktop app's session), apps installed in `/Applications` or `~/Applications` with their helpers, and the Outcome Factory engine. Every lever that ends a process (orphans, leftover test runs, idle tool servers) asks the same check, and keeps a whole run or copy that holds one. Apps you list in `quitApps` are still asked to quit.
- It never touches macOS system processes, virtual machines, or any run whose tree matches your never-touch list (your sessions, model calls, servers). The exceptions run as root: the fseventsd restart, allowed by a rule that names that command alone, and the Mac app's Spotlight helper, which can only add folders under your home folder to Spotlight's exclusions and remove the ones it added.
- It never pauses a run holding a git command, or a run a person is watching in a terminal; those are lowered only.
- It writes each pause to a record before it pauses. If Virama stops or the Mac restarts, it resumes everything in the record first.
- After every resume it checks that nothing is still stopped, and logs an alert if something is.
- Logs name a run as its folder and a short command ("atlas · npm test"), never a full command line. The folder name stays on your Mac.

## Use

```
virama watch                            # live screen: CPU, memory, disk, what Virama holds, each step-in and cleanup
virama watch --history 3                # the same, with the last 3 hours first
virama history --hours 24               # the step-ins of a past window, printed once
virama report                           # the step-in count and the last step-in, from the log
virama once --config virama.json        # what it sees now, and what it may do to each run
virama run --config virama.json --dry-run   # watch only: log every step it would take
virama run --config virama.json         # the always-on job
virama status | lower | pause | resume | resume-all
virama config [<key> [<value>]]          # read or save a setting; the running job reloads it at its next check
virama install-agent --config virama.json   # write the launchd job; you load it
virama install-agent --fseventsd-restart    # also install the root rule for that restart (asks for your password once)
virama spotlight-folders                # the code folders the Mac app keeps out of Spotlight, as JSON
virama spotlight-off                    # remove the Mac app's Spotlight helper and every exclusion it added
virama update                           # install the newest version in place of the one the launchd job runs
```

**Updates.** After a command you run in a terminal, a bordered notice names your version, the newest one and `virama update` (for a global npm install, the npm command and the restart command), when a newer one is out. It checks npm in the background at most once a day and never makes a command wait. It is silent after `run`, `watch` and `update`, when output is not a terminal, and when `NO_UPDATE_NOTIFIER` or `CI` is set; a failed check prints nothing. `virama update` installs the newest version into a new folder beside the app the launchd job runs, checks it (and, when the new version names trash-panda, that it holds exactly that version), resumes every paused run, waits for a running trash-panda cleanup, moves the app to `<app>.old`, puts the new copy in its place and restarts the job (a changed job file is unloaded and loaded again). When no `live.json` that carries the new version arrives within 30 seconds (the old job writes it until it stops), or any step after the move fails, it puts `.old` and its job file back, restarts that and says why. Only one update runs at a time. It never updates a git checkout or a folder npm manages; for a global npm install it prints the npm command and the restart command instead. With `autoUpdate` on, the always-on job starts the same update in its own process at most once a day, a failed try included, and never while hot; an update never turns it on. Every check and update writes `~/.virama/update.json`. Network: the notice check, the version lookup and the install reach the npm registry (`registry.npmjs.org`).

`virama watch` shows a Disk row (free space, with ticks at trash-panda's low and critical marks) while `runTrashPanda` is on, each cleanup with why it started and the space it freed, fseventsd's memory under a HOT line, and one line under the title when `~/.virama/update.json` names a newer version.

`virama install-agent` writes the launchd job with the Node that `nodePath` names (else the one the saved job already runs; never the Node of the command itself) and links `virama` into `~/.local/bin`; `scripts/update-local.sh` copies this checkout's last commit, runs the tests on that copy, installs it to `~/.virama/app` and reloads the job, putting the old copy back when no `live.json` that carries the new version arrives within 30 seconds. With no `--config`, every command uses `~/.virama/config.json` when it exists.

The always-on job reads its settings file again whenever it changes: no restart. A file with a bad value keeps the last good settings and logs why. `statePath`, `logPath` and `verdictPath` change at the next start. Turning `dryRun` on resumes every paused run first. `~/.virama/live.json` names the command that runs Virama, its settings file and its version.

Virama logs to `~/.virama/log.jsonl`: one JSON line per verdict change and per step, and one reading a minute (CPU busy over the last 10 seconds, memory pressure, verdict and the marks it used). The file rotates to `log.jsonl.1` at 5 MB. A line that cannot be written there (a full disk) goes to standard output, and Virama keeps running.

## Settings

Settings live in one JSON file; every setting has a default, and an unknown setting stops Virama with `unknown setting`. Both marks must be between 40 and 95, and the low mark below the high mark. Start from an example and check it with `virama run --config <file> --dry-run`:

| Example | For | What it adds |
|---|---|---|
| [`examples/claude-code.json`](examples/claude-code.json) | Claude Code fleets with test suites | test runners, builds and Claude plugin tests as bulk work, one plugin test at a time; headless Claude runs, stream-json sessions and `codex` never touched; orphaned runs ended, a detached server with bulk work under it included |
| [`examples/codex.json`](examples/codex.json) | Codex CLI fleets | the same test runners and builds as bulk work; `codex` never touched; orphaned runs ended, a detached server with bulk work under it included |
| [`examples/cursor-windsurf.json`](examples/cursor-windsurf.json) | Cursor or Windsurf agents | the same test runners and builds as bulk work; anything inside `Cursor.app` or `Windsurf.app`, and the Cursor CLI (`cursor-agent`, `agent`), never touched |

A test run an editor agent starts in a terminal's foreground is lowered only, unless `pauseForeground` is `true`.

| Setting | Default | What it sets |
|---|---|---|
| `highMark` | `90` | CPU percent that counts as hot |
| `lowMark` | `70` | CPU percent that counts as cool again |
| `intervalSec` | `1` | seconds between readings |
| `actSec` | `10` | at most one step or resume this often |
| `holdSec` | `30` | how long a reading must hold before it counts |
| `memCoolSec` | `120` | after yellow or red memory, how long pressure must hold green before the verdict turns cool, a memory-hot spell ends and `onRAMCold` runs; at least `holdSec` |
| `statePath` | `null` | pause record; `null` is `~/.virama/paused.json` |
| `verdictPath` | `null` | "hot" or "cool" file; `null` is `~/.virama/verdict` |
| `logPath` | `null` | the log; `null` is `~/.virama/log.jsonl` |
| `logMaxBytes` | `5242880` | the log rotates past this size |
| `deadWorkCommand` | `null` | a cleanup command run in step 1, e.g. `["zclean", "--yes"]` |
| `endOrphans` | `false` | ends bulk runs that lost their owner: at step 1 and every `actSec` between incidents. A run counts when launchd adopted it, or adopted a process above it that is no launchd job and whose process group leader is gone (a test pool left by an exited push check); then that whole tree ends, [a server in it included](#what-it-does). A tree that holds a `claude` or `codex` session is kept |
| `orphanGraceSec` | `120` | an orphaned run, or the adopted process above it, must be at least this old |
| `orphanKillSec` | `10` | an orphan still alive this long after the polite stop is force-ended |
| `quitApps` | `[]` | apps asked to quit in step 2 |
| `bulk` | `[]` | patterns: a process whose command matches starts a bulk run |
| `neverTouch` | `[]` | patterns: a run holding a match is never lowered or paused |
| `lowerOnly` | `["(^\|/)git( \|$)"]` | patterns: a run holding a match is lowered, never paused |
| `lowerOnlyUnder` | `[]` | patterns: a run started under a matching ancestor is lowered, never paused |
| `pauseForeground` | `false` | `false`: runs in a terminal's foreground are lowered only |
| `kindCaps` | `{}` | bulk pattern to the most runs of that kind left running at once |
| `runTrashPanda` | `false` | start trash-panda cleanups for low disk, its schedule and hot memory, and take charge of its triggers |
| `trashPandaWhenMemoryHot` | `true` | with `runTrashPanda`, hot memory starts a worktrees-only cleanup |
| `endLeftoverTests` | `true` | while memory is the hot cause, end test runs whose session has ended |
| `endLeftoverTestsEverySec` | `300` | how often that runs again while memory stays the cause; 60 or more |
| `toolServerCopiesWarn` | `6` | report a tool server program running in at least this many copies; 2 or more |
| `endIdleToolServers` | `true` | while hot, end [idle tool server copies](#what-it-does) over 10 minutes old |
| `onHot` | `null` | script run when CPU or memory turns hot and the Mac was cold |
| `onCPUHot` | `null` | script run when CPU turns hot |
| `onRAMHot` | `null` | script run when memory turns hot |
| `onCold` | `null` | script run when CPU and memory are both cold again |
| `onCPUCold` | `null` | script run when CPU turns cold |
| `onRAMCold` | `null` | script run when memory turns cold |
| `scriptTimeoutSec` | `60` | a script still running this long is ended, with its children |
| `fseventsdRestart` | `true` | restart fseventsd past `fseventsdRestartMb` |
| `fseventsdRestartMb` | `500` | fseventsd memory that triggers a restart; not below `fseventsdLogMb` |
| `fseventsdLogMb` | `100` | fseventsd memory past which its log lines are saved |
| `fseventsdRestartMinGapSec` | `3600` | at most one restart attempt this often |
| `spotlightExclude` | `null` | folders kept out of Spotlight, each starting `/` or `~/`; `null` is the list under Spotlight exclusions, `[]` is off |
| `nodePath` | `null` | full path of the Node, 22 or later, that the launchd job and `virama update` use; `null` is the one the saved job runs |
| `autoUpdate` | `false` | the always-on job installs a newer version by itself, at most once a day, never while hot |
| `metrics` | `false` | send anonymous counts once a day; every field is in [`docs/telemetry.md`](docs/telemetry.md) |
| `dryRun` | `false` | watch only: log every step, take none |

## Licence

MIT.
