#!/bin/bash
# 연차관리 APK 빌드 (Gradle 없이 aapt2 + javac + d8 직접 빌드)
set -e
cd "$(dirname "$0")"

JAVA_HOME="${JAVA_HOME:-$HOME/workspace/.jdk/jdk-17.0.21.1+2}"
ANDROID_HOME="${ANDROID_HOME:-$HOME/android-sdk}"
SDK="$ANDROID_HOME"
AAPT2="$SDK/build-tools/34.0.0/aapt2"
D8="$SDK/build-tools/34.0.0/d8"
ALIGN="$SDK/build-tools/34.0.0/zipalign"
SIGNER="$SDK/build-tools/34.0.0/apksigner"
export PATH="$JAVA_HOME/bin:$PATH"

rm -rf build && mkdir -p build/gen build/obj build/dex

echo "== 리소스 컴파일 =="
"$AAPT2" compile --dir app/src/main/res -o build/compiled.zip
"$AAPT2" link -o build/app.unaligned.apk --manifest app/src/main/AndroidManifest.xml \
  -I "$SDK/platforms/android-34/android.jar" -R build/compiled.zip --java build/gen \
  --auto-add-overlay --version-code 1 --version-name 1.0.0 \
  --min-sdk-version 26 --target-sdk-version 34

echo "== 자바 컴파일 =="
find app/src/main/java build/gen -name "*.java" > build/sources.txt
javac -encoding UTF-8 -source 17 -target 17 \
  -cp "$SDK/platforms/android-34/android.jar" -d build/obj @build/sources.txt

echo "== DEX 변환 =="
"$D8" --lib "$SDK/platforms/android-34/android.jar" --output build/dex $(find build/obj -name "*.class")

echo "== APK 조립 =="
cp build/app.unaligned.apk build/app.unsigned.apk
(cd build && zip -q -j app.unsigned.apk dex/classes.dex)
"$ALIGN" -f -p 4 build/app.unsigned.apk build/app.aligned.apk

if [ ! -f ~/.android/debug.keystore ]; then
  mkdir -p ~/.android
  keytool -genkeypair -keystore ~/.android/debug.keystore -storepass android \
    -alias androiddebugkey -keypass android -keyalg RSA -keysize 2048 -validity 10000 \
    -dname "CN=Android Debug,O=Android,C=US"
fi

"$SIGNER" sign --ks ~/.android/debug.keystore --ks-key-alias androiddebugkey \
  --ks-pass pass:android --key-pass pass:android \
  --out build/VacationManager-v1.0.0.apk build/app.aligned.apk
"$SIGNER" verify --verbose build/VacationManager-v1.0.0.apk

echo "== 완료: build/VacationManager-v1.0.0.apk =="
ls -la build/VacationManager-v1.0.0.apk
