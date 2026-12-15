#!/bin/sh
# SPDX-License-Identifier: Apache-2.0
# Chạy bài thử codec/mux trên Chrome hệ thống (headless), rồi kiểm mp4 bằng PyAV và torchcodec.
# Dùng: sh tools/spikes/codec/run.sh [số giây=10]. Kết quả: tools/spikes/codec/dist/_out/.
# CHROME: đường dẫn Chrome (mặc định bản cài ở /Applications). COMPAT_PYTHON: python có lerobot 0.6.1.
# HEADED=1: mở cửa sổ Chrome thật (có thể khác headless về mã hoá phần cứng).
# CHROME_FLAGS: cờ thêm, ví dụ `--no-sandbox` trên máy ảo Ubuntu 24.04 (AppArmor chặn user namespace).
set -eu
here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../../.." && pwd)
seconds=${1:-10}
chrome=${CHROME:-/Applications/Google Chrome.app/Contents/MacOS/Google Chrome}
py=${COMPAT_PYTHON:-python3}
out="$here/dist/_out"
port=$(node -e "const s=require('net').createServer().listen(0,'127.0.0.1',()=>{console.log(s.address().port);s.close()})")
profile=$(mktemp -d "${TMPDIR:-/tmp}/faibotic-codec-chrome.XXXXXX")

(cd "$root" && pnpm --filter @faibotic/spike-codec build)
rm -f "$out"/*.mp4 "$out/result.json"
(cd "$here" && SPIKE_PORT=$port pnpm exec vite preview --config spike.vite.config.ts --host 127.0.0.1) &
server=$!
headless=--headless=new
[ "${HEADED:-0}" = "1" ] && headless=
sleep 2
"$chrome" $headless --user-data-dir="$profile" --no-first-run --no-default-browser-check \
  --enable-unsafe-webgpu ${CHROME_FLAGS:-} "http://127.0.0.1:$port/?seconds=$seconds" >/dev/null 2>&1 &
browser=$!
cleanup() {
  kill "$browser" "$server" 2>/dev/null || true
  rm -rf "$profile" 2>/dev/null || true
}
trap cleanup EXIT INT TERM

waited=0
until [ -f "$out/result.json" ]; do
  waited=$((waited + 1))
  if [ "$waited" -gt $((seconds * 8 + 120)) ]; then
    echo "quá giờ chờ result.json" >&2
    exit 1
  fi
  sleep 1
done
sleep 1
eval "$(cd "$root/tools/compat" && "$py" -m faibotic_compat.ffshim)"
(cd "$root/tools/compat" && "$py" -m faibotic_compat.video_gate "$out" --fps 30 --gop 2 --json "$out/gate.json")
