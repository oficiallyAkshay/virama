#!/usr/bin/env bash
# Builds the release binary and wraps it as "Virama.app", with the engine inside it.
# Usage: bash mac/bundle.sh [output folder]      default output: mac/.build/bundle
# Needs Xcode and npm. The app is signed ad hoc only; the release workflow signs it for real.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo="$(dirname "$here")"
out="${1:-$here/.build/bundle}"
app="$out/Virama.app"
version="$(sed -n 's/.*"version": *"\([^"]*\)".*/\1/p' "$repo/package.json" | head -n 1)"
version="${version:-0.0.0}"

swift build --package-path "$here" -c release
bin="$(swift build --package-path "$here" -c release --show-bin-path)"

rm -rf "$app"
mkdir -p "$app/Contents/MacOS" "$app/Contents/Resources/art" "$app/Contents/Resources/engine"
cp "$bin/Virama" "$app/Contents/MacOS/Virama"
# The Spotlight helper: a launch daemon the app registers with SMAppService. Its file name is the name macOS shows.
helper="Virama - Exclude code folders from Spotlight"
mkdir -p "$app/Contents/Library/LaunchDaemons"
cp "$bin/virama-spotlight-helper" "$app/Contents/MacOS/$helper"
cat > "$app/Contents/Library/LaunchDaemons/io.github.virama.spotlight.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0">
<dict>
	<key>Label</key>
	<string>io.github.virama.spotlight</string>
	<key>BundleProgram</key>
	<string>Contents/MacOS/$helper</string>
	<key>MachServices</key>
	<dict>
		<key>io.github.virama.spotlight</key>
		<true/>
	</dict>
	<key>AssociatedBundleIdentifiers</key>
	<array>
		<string>io.github.virama.app</string>
	</array>
</dict>
</plist>
PLIST
cp "$here/design/claude.svg" "$here/design/cursor.svg" "$here/design/logo.png" "$app/Contents/Resources/art/"

# The engine the setup copies to ~/.virama/app: the package's own files and its locked packages.
engine="$app/Contents/Resources/engine"
cp -R "$repo/bin" "$repo/src" "$repo/examples" "$repo/package.json" "$repo/package-lock.json" "$repo/LICENSE" "$engine/"
(cd "$engine" && npm ci --omit=dev --ignore-scripts --no-audit --no-fund)
find "$engine/node_modules" -type d -name .bin -prune -exec rm -rf {} +

iconset="$out/Virama.iconset"
rm -rf "$iconset"
mkdir -p "$iconset"
for size in 16 32 128 256; do
  sips -z "$size" "$size" "$repo/assets/logo-512.png" --out "$iconset/icon_${size}x${size}.png" > /dev/null
  sips -z "$((size * 2))" "$((size * 2))" "$repo/assets/logo-512.png" --out "$iconset/icon_${size}x${size}@2x.png" > /dev/null
done
iconutil -c icns "$iconset" -o "$app/Contents/Resources/Virama.icns"
rm -rf "$iconset"

cat > "$app/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0">
<dict>
	<key>CFBundleIdentifier</key>
	<string>io.github.virama.app</string>
	<key>CFBundleName</key>
	<string>Virama</string>
	<key>CFBundleDisplayName</key>
	<string>Virama</string>
	<key>CFBundleExecutable</key>
	<string>Virama</string>
	<key>CFBundleIconFile</key>
	<string>Virama</string>
	<key>CFBundlePackageType</key>
	<string>APPL</string>
	<key>CFBundleShortVersionString</key>
	<string>$version</string>
	<key>CFBundleVersion</key>
	<string>$version</string>
	<key>LSMinimumSystemVersion</key>
	<string>14.0</string>
	<key>LSUIElement</key>
	<true/>
	<key>NSHighResolutionCapable</key>
	<true/>
</dict>
</plist>
PLIST

# Inside out: the helper first, under the identifier the app's connection requires.
codesign --force --sign - --identifier io.github.virama.spotlight "$app/Contents/MacOS/$helper"
codesign --force --sign - "$app"
echo "Made $app"
