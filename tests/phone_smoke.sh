#!/bin/bash
# يعمل داخل GitHub Actions: يشغّل التطبيق على هاتف وهمي ويختبر الخادم المدمج.
set -e
adb install "$(find apk -name '*.apk' | head -1)"
adb shell am start -W -n com.shop.accounting/.MainActivity
adb forward tcp:8756 tcp:8756
for _ in $(seq 60); do curl -sf http://127.0.0.1:8756/api/setup && break; sleep 2; done
if ! python3 tests/phone_smoke.py; then
  adb logcat -d | grep -iE 'python|AndroidRuntime|chromium' | tail -80
  exit 1
fi
