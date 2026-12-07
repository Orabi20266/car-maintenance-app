#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
ANDROID_DIR="$ROOT_DIR/android-app"
WWW_DIR="$ANDROID_DIR/app/src/main/assets/www"

echo "Syncing web assets from public/ to $WWW_DIR..."
rm -rf "$WWW_DIR"
mkdir -p "$WWW_DIR"
cp -R "$ROOT_DIR/public/." "$WWW_DIR/"

cd "$ANDROID_DIR"
if [ -x "./gradlew" ]; then
  ./gradlew assembleDebug
elif command -v gradle >/dev/null 2>&1; then
  gradle assembleDebug
else
  echo "Error: Neither ./gradlew nor gradle is installed. Open android-app/ in Android Studio or install JDK 17 + Gradle + Android SDK." >&2
  exit 1
fi

echo "APK built at: $ANDROID_DIR/app/build/outputs/apk/debug/app-debug.apk"
