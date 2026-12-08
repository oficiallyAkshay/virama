# Virama for Mac: design

The approved look of the Mac app. Open `index.html` in a browser: the setup pages move, and every other screen is drawn from real numbers. `setup.jpg` shows stills of the setup.

## What the app is

- A SwiftUI menu bar app in `mac/`, built like trash-panda's: a Core target (logic, Foundation only), a Views target, the App target, and a picture tool that renders each screen to PNG. No package dependencies. Swift Testing.
- It talks to the engine only through the `virama` command and the files in `~/.virama/` (`live.json`, `paused.json`, `log.jsonl`, `update.json`). It polls every 3 seconds. Every change goes through the command, and the app reads the result back.
- Liquid Glass on macOS 26, material before that.

## One icon for Virama and Trash Panda

- The panel has two tabs: Load (Virama) and Disk (Trash Panda's views). Trash Panda's own icon steps aside while this app runs.
- The icon shows the most important state: Hot > Disk critical > Virama off > Runs held > Disk low > Cleaning > Update ready > plain.

## Visual language

- The glyph: an octagon with a hex cell cut out.
- The stop sign: eight-sided and red (`#c8322a`). It is the only red, and it shows only while hot.
- Shell cells: one hex per held run. Tones amber `#b5762a`, olive `#6d6a2f`, bark `#4b3423`.
- An octagon marks where Virama steps in on the CPU bar. A faint hex texture sits behind the verdict.
- Every label is in sentence case. No text is all lower case or all capitals.

## Setup (seven pages, one line of text each)

Each page shows one change, drawn from three parts only: hex cells (test runs), the octagon (Virama) and one meter (the Mac).

1. Welcome: "Stop your Mac from redlining." Runs pour into the meter and it turns red; the octagon steps in, the rest wait, the meter settles.
2. Helpers: "Which AI helpers do you use?" A run leaves the helper and waits at the octagon; the helper keeps working. Found helpers start ticked.
3. Trash Panda (recommended): "Better with Trash Panda." The old copies are the red end of the memory bar; Trash Panda lifts them out.
4. File watcher (recommended, asks for the password once): the ring fills to the 500 MB mark, then fseventsd restarts small.
5. Updates (recommended): "Stay up to date." Turns on `autoUpdate` for the engine and update checks for the app. The new version waits while the Mac is busy, then takes the old one's place.
6. Anonymous counts (off until chosen): "Help make Virama better." The numbers travel; names, paths, files and code stay on the Mac. Same rules as trash-panda's metrics: off by default, every field listed in a doc.
7. Ready: "Virama lives in your menu bar." The icon in its four states. Start at login, on by default.

Then "Virama is on". If Node.js is missing, the one error page: "Virama needs Node.js."

## Motion

The rules are Emil Kowalski's (`emilkowalski/skills`: animate, choreograph, apple-design).

- One curve family: ease-out `cubic-bezier(.23, 1, .32, 1)` for anything that enters or leaves, ease-in-out `cubic-bezier(.77, 0, .175, 1)` for anything that moves on screen. In SwiftUI: springs with no bounce (`.spring(duration: 0.4, bounce: 0)`) for moves, `.easeOut` for fades.
- Nothing appears from nothing: enter from opacity 0 and scale 0.95. Nothing pops, shakes, breathes or loops for show.
- One lead per scene; support follows it; staggers are uneven and short.
- Items never pass through each other: the octagon lifts to let a run through.
- Numbers count to their new value with the move that causes it.
- The setup animation keeps playing under Reduce Motion (it is the explanation); other loops stop.
- The mockup uses Motion (motion.dev) timelines; the app uses SwiftUI's own animations.
