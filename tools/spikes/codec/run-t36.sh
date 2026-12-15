#!/bin/sh
# SPDX-License-Identifier: Apache-2.0
# T3.6 (WP-305b): Chrome thật ghi 5 episode × 2 camera vào OPFS, đang ghi episode 6 thì giết cả nhóm tiến trình
# Chrome bằng SIGKILL (như tab hay trình duyệt chết); mở lại cùng hồ sơ: writer `resume` khôi phục, ghi tiếp tới
# 7 episode, xuất dataset; LeRobotDataset 0.6.1 kiểm bằng PyAV và torchcodec.
# Dùng: sh tools/spikes/codec/run-t36.sh [recording|saving] [h264|av1]. CHROME, CHROME_FLAGS, COMPAT_PYTHON
# như run.sh. Kết quả: dist/_out/t36-<kill>-<codec>/{recover.json, dataset/}.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../../.." && pwd)
kill_at=${1:-recording}
codec=${2:-h264}
tag="t36-$kill_at-$codec"
chrome=${CHROME:-/Applications/Google Chrome.app/Contents/MacOS/Google Chrome}
py=${COMPAT_PYTHON:-python3}
out="$here/dist/_out/$tag"
port=$(node -e "const s=require('net').createServer().listen(0,'127.0.0.1',()=>{console.log(s.address().port);s.close()})")
profile=$(mktemp -d "${TMPDIR:-/tmp}/faibotic-t36-chrome.XXXXXX")

[ "${SKIP_BUILD:-0}" = "1" ] || (cd "$root" && pnpm --filter @faibotic/spike-codec build)
rm -rf "$out"
mkdir -p "$out"
(cd "$here" && SPIKE_PORT=$port pnpm exec vite preview --config spike.vite.config.ts --host 127.0.0.1) &
server=$!
browser=
cleanup() {
  [ -n "$browser" ] && /bin/kill -9 -- "-$browser" 2>/dev/null || true
  kill "$server" 2>/dev/null || true
  rm -rf "$profile" 2>/dev/null || true
}
trap cleanup EXIT INT TERM
sleep 2

launch() {
  setsid "$chrome" --headless=new --user-data-dir="$profile" --no-first-run --no-default-browser-check \
    ${CHROME_FLAGS:-} "http://127.0.0.1:$port/t36.html?phase=$1&kill=$kill_at&codec=$codec&tag=$tag" >/dev/null 2>&1 &
  browser=$!
}
wait_for() {
  n=0
  until grep -q "$2" "$1" 2>/dev/null; do
    n=$((n + 1))
    [ "$n" -gt 15000 ] && { echo "quá giờ chờ $2 trong $1" >&2; return 1; }
    if [ -f "$out/write.json" ]; then cat "$out/write.json" >&2; return 1; fi
    sleep 0.02
  done
}

launch write
stage=recording
[ "$kill_at" = saving ] && stage='"sav'
wait_for "$out/progress-write.json" "$stage"
/bin/kill -9 -- "-$browser"
browser=
cp "$out/progress-write.json" "$out/killed-at.json"
echo "đã giết Chrome: $(cat "$out/killed-at.json")"
sleep 1
launch recover
wait_for "$out/recover.json" '"'
sleep 2
/bin/kill -9 -- "-$browser" 2>/dev/null || true
browser=
if grep -q '"error"' "$out/recover.json"; then
  cat "$out/recover.json" >&2
  exit 1
fi
"$py" -c "import json,sys; r=json.load(open(sys.argv[1])); print(json.dumps({k: r[k] for k in ('recovery','openedWith','handle','writeMethod','lateFrames')}, ensure_ascii=False))" "$out/recover.json"
ln -sf recover.json "$out/result.json"
eval "$(cd "$root/tools/compat" && "$py" -m faibotic_compat.ffshim)"
(cd "$root/tools/compat" && COMPAT_T36_DIR=$out COMPAT_T31_DIR=$out "$py" -m pytest -s \
  tests/test_dataset_v3_video.py tests/test_dataset_v3_recovery.py::test_t3_6_browser_kill_recovered)
