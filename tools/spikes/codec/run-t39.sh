#!/bin/sh
# SPDX-License-Identifier: Apache-2.0
# T3.9 (WP-305b): ghi 30 phút (mặc định 30 episode × 60 s, 2 camera 640×480, 30 Hz) bằng writer v3 thật vào OPFS
# thật trong Chrome headless; lấy mẫu RSS cả nhóm tiến trình Chrome mỗi 10 s, worker báo số VideoFrame đang mở,
# byte đang đệm, hàng đợi mã hoá. Đạt khi RSS trung vị phút 25–30 không quá 110% phút 5–10 (như T2.5) và
# VideoFrame mở luôn ≤ 4. Dùng: sh run-t39.sh [episodes=30] [frames=1800] [codec=h264].
# CHROME, CHROME_FLAGS như run.sh. Kết quả: dist/_out/t39/{memory.json, samples.json, rss.csv, summary.json}.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../../.." && pwd)
episodes=${1:-30}
frames=${2:-1800}
codec=${3:-h264}
tag=t39
chrome=${CHROME:-/Applications/Google Chrome.app/Contents/MacOS/Google Chrome}
out="$here/dist/_out/$tag"
port=$(node -e "const s=require('net').createServer().listen(0,'127.0.0.1',()=>{console.log(s.address().port);s.close()})")
profile=$(mktemp -d "${TMPDIR:-/tmp}/faibotic-t39-chrome.XXXXXX")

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
setsid "$chrome" --headless=new --user-data-dir="$profile" --no-first-run --no-default-browser-check \
  ${CHROME_FLAGS:-} "http://127.0.0.1:$port/t36.html?phase=memory&episodes=$episodes&frames=$frames&codec=$codec&tag=$tag" \
  >/dev/null 2>&1 &
browser=$!
start=$(date +%s)
echo "t_s,rss_kb" >"$out/rss.csv"
limit=$((episodes * frames / 30 + 600))
until [ -f "$out/memory.json" ]; do
  now=$(($(date +%s) - start))
  [ "$now" -gt "$limit" ] && { echo "quá giờ" >&2; exit 1; }
  rss=$(ps -eo pgid=,rss= | awk -v g="$browser" '$1==g {s+=$2} END {print s+0}')
  echo "$now,$rss" >>"$out/rss.csv"
  sleep 10
done
uptime | tee "$out/uptime.txt"
node -e '
const fs = require("fs"), out = process.argv[1];
const mem = JSON.parse(fs.readFileSync(`${out}/memory.json`, "utf8"));
if (mem.error) { console.error(mem.error); process.exit(1); }
const samples = JSON.parse(fs.readFileSync(`${out}/samples.json`, "utf8"));
const rss = fs.readFileSync(`${out}/rss.csv`, "utf8").trim().split("\n").slice(1).map((l) => l.split(",").map(Number));
const total = rss[rss.length - 1][0];
const med = (a) => { const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length / 2)]; };
const win = (a, b) => med(rss.filter(([t]) => t >= a * total && t < b * total).map(([, r]) => r));
const early = win(1 / 6, 2 / 6), late = win(5 / 6, 1.01);
const maxOpen = Math.max(mem.maxOpenFrames, ...samples.map((s) => s.openFrames));
const summary = {
  wallS: mem.wallS, episodes: mem.handle.totalEpisodes, frames: mem.handle.totalFrames, lateFrames: mem.lateFrames,
  rssEarlyMedianKb: early, rssLateMedianKb: late, rssRatio: late / early, rssMaxKb: Math.max(...rss.map(([, r]) => r)),
  maxOpenFrames: maxOpen, maxBufferedBytes: Math.max(...samples.map((s) => s.bufferedBytes)),
  maxEncodeQueue: Math.max(...samples.map((s) => s.encodeQueue)), opfsUsageBytes: samples[samples.length - 1]?.usageBytes,
  pass: late / early <= 1.1 && maxOpen <= 4,
};
fs.writeFileSync(`${out}/summary.json`, JSON.stringify(summary, null, 2) + "\n");
console.log(JSON.stringify(summary));
if (!summary.pass) process.exit(1);
' "$out"
