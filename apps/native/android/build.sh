#!/usr/bin/env bash
set -euo pipefail
workspace=$(cd "$(dirname "$0")/../../.." && pwd)
: "${ANDROID_JAR:?Set ANDROID_JAR to the platform android.jar}"
: "${ANDROID_BUILD_TOOLS:?Set ANDROID_BUILD_TOOLS to the SDK build-tools directory}"
: "${ORBIT_ZXING_JAR:?Set ORBIT_ZXING_JAR to the ZXing core JAR}"
: "${ORBIT_ANDROID_KEYSTORE:?Set ORBIT_ANDROID_KEYSTORE to a local signing keystore}"
: "${ORBIT_ANDROID_PASSWORD_FILE:?Set ORBIT_ANDROID_PASSWORD_FILE to a protected password file}"
output=${1:-"$workspace/test-results/native"}
mkdir -p "$output"
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
mkdir -p "$work/classes" "$work/dex" "$work/res/drawable"
cp "$workspace/apps/native/android/orbit_launcher.xml" "$work/res/drawable/"
"$ANDROID_BUILD_TOOLS/aapt2" compile --dir "$work/res" -o "$work/resources.zip"
"$ANDROID_BUILD_TOOLS/aapt2" link -I "$ANDROID_JAR" --manifest "$workspace/apps/native/android/AndroidManifest.xml"   -R "$work/resources.zip" -o "$work/base.apk"
javac --release 8 -cp "$ANDROID_JAR:$ORBIT_ZXING_JAR" -d "$work/classes" "$workspace"/apps/native/android/*.java
jar cf "$work/classes.jar" -C "$work/classes" .
"$ANDROID_BUILD_TOOLS/d8" --release --min-api 26 --lib "$ANDROID_JAR" --output "$work/dex" "$work/classes.jar" "$ORBIT_ZXING_JAR"
jar uf "$work/base.apk" -C "$work/dex" classes.dex
mkdir -p "$work/assets/direct"
cp "$workspace/apps/native/direct/"* "$workspace/apps/web/app.css" "$workspace/apps/web/orbit.png" "$work/assets/direct/"
jar uf "$work/base.apk" -C "$work" assets
jar uf "$work/base.apk" -C "$workspace/apps/native" THIRD-PARTY.txt
"$ANDROID_BUILD_TOOLS/zipalign" -f -p 4 "$work/base.apk" "$work/aligned.apk"
"$ANDROID_BUILD_TOOLS/apksigner" sign --ks "$ORBIT_ANDROID_KEYSTORE" --ks-key-alias orbit   --ks-pass "file:$ORBIT_ANDROID_PASSWORD_FILE" --out "$output/Orbit-Android.apk" "$work/aligned.apk"
"$ANDROID_BUILD_TOOLS/apksigner" verify --verbose --print-certs "$output/Orbit-Android.apk"
