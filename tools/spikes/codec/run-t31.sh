#!/bin/sh
# SPDX-License-Identifier: Apache-2.0
# T3.1 (WP-303a): writer v3 thật trong Chrome headless ghi 10 episode × 2 camera, rồi LeRobotDataset 0.6.1
# kiểm bằng PyAV và torchcodec (tools/compat/tests/test_dataset_v3_video.py).
# Dùng: sh tools/spikes/codec/run-t31.sh ["<tham số URL>"], mặc định "episodes=10&frames=60".
#   Đo RAM episode 5 phút × 2 camera: sh run-t31.sh "episodes=1&frames=9000&save=0&tag=ram"
# CHROME, CHROME_FLAGS, COMPAT_PYTHON như run.sh. Kết quả: dist/_out/<tag>/{result.json,dataset/,rss.txt}.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../../.." && pwd)
query=${1:-episodes=10&frames=60}
tag=$(printf '%s' "$query" | sed -n 's/.*tag=\([A-Za-z0-9_-]*\).*/\1/p')
tag=${tag:-t31}
chrome=${CHROME:-/Applications/Google Chrome.app/Contents/MacOS/Google Chrome}
py=${COMPAT_PYTHON:-python3}
out="$here/dist/_out/$tag"
port=$(node -e "const s=require('net').createServer().listen(0,'127.0.0.1',()=>{console.log(s.address().port);s.close()})")
profile=$(mktemp -d "${TMPDIR:-/tmp}/faibotic-t31-chrome.XXXXXX")

(cd "$root" && pnpm --filter @faibotic/spike-codec build)
rm -rf "$out"
mkdir -p "$out"
(cd "$here" && SPIKE_PORT=$port pnpm exec vite preview --config spike.vite.config.ts --host 127.0.0.1) &
server=$!
sleep 2
# WebCodecs chỉ có trong secure context: mở trang qua 127.0.0.1.
"$chrome" --headless=new --user-data-dir="$profile" --no-first-run --no-default-browser-check \
  ${CHROME_FLAGS:-} "http://127.0.0.1:$port/t31.html?$query&tag=$tag" >/dev/null 2>&1 &
browser=$!
cleanup() {
  kill "$browser" "$server" 2>/dev/null || true
  rm -rf "$profile" 2>/dev/null || true
}
trap cleanup EXIT INT TERM

# RSS đỉnh (KB) của mọi tiến trình Chrome dùng hồ sơ này, lấy mẫu mỗi giây.
peak=0
waited=0
until [ -f "$out/result.json" ]; do
  rss=$(ps -axo rss=,command= | grep -F "$profile" | grep -v grep | awk '{s+=$1} END {print s+0}')
  [ "$rss" -gt "$peak" ] && peak=$rss
  waited=$((waited + 1))
  if [ "$waited" -gt 1800 ]; then
    echo "quá giờ chờ result.json" >&2
    exit 1
  fi
  sleep 1
done
sleep 1
echo "chrome_rss_peak_kb=$peak" | tee "$out/rss.txt"
"$py" -c "import json,sys; r=json.load(open(sys.argv[1])); print(json.dumps(r.get('summary', r), ensure_ascii=False))" "$out/result.json"
if grep -q '"error"' "$out/result.json"; then
  echo "T3.1 lỗi trong trình duyệt" >&2
  exit 1
fi
[ -d "$out/dataset" ] || exit 0
eval "$(cd "$root/tools/compat" && "$py" -m faibotic_compat.ffshim)"
(cd "$root/tools/compat" && COMPAT_T31_DIR=$out "$py" -m pytest -s tests/test_dataset_v3_video.py)
