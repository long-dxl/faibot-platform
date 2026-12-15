#!/bin/sh
# SPDX-License-Identifier: Apache-2.0
# Bài thử ghi nguyên tử trên OPFS (WP-305b): với mỗi cách ghi (inplace, writable, swap), ghi đè một file 8 MB mãi
# rồi giết cả nhóm tiến trình Chrome bằng SIGKILL ở thời điểm ngẫu nhiên, mở lại cùng hồ sơ và đọc file.
# Dùng: sh tools/spikes/codec/run-opfs.sh [số lần giết mỗi cách=10]. CHROME, CHROME_FLAGS như run.sh.
# Kết quả: dist/_out/opfs-summary.json (mỗi cách: số lần file còn nguyên, file tạm còn sót, tốc độ ghi).
set -eu
here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../../.." && pwd)
rounds=${1:-10}
chrome=${CHROME:-/Applications/Google Chrome.app/Contents/MacOS/Google Chrome}
out="$here/dist/_out"
port=$(node -e "const s=require('net').createServer().listen(0,'127.0.0.1',()=>{console.log(s.address().port);s.close()})")

[ "${SKIP_BUILD:-0}" = "1" ] || (cd "$root" && pnpm --filter @faibotic/spike-codec build)
(cd "$here" && SPIKE_PORT=$port pnpm exec vite preview --config spike.vite.config.ts --host 127.0.0.1) &
server=$!
browser=
cleanup() {
  [ -n "$browser" ] && /bin/kill -9 -- "-$browser" 2>/dev/null || true
  kill "$server" 2>/dev/null || true
}
trap cleanup EXIT INT TERM
sleep 2

# Mở Chrome trong nhóm tiến trình riêng (setsid) để giết được cả trình duyệt lẫn renderer cùng lúc.
launch() {
  setsid "$chrome" --headless=new --user-data-dir="$1" --no-first-run --no-default-browser-check \
    ${CHROME_FLAGS:-} "http://127.0.0.1:$port/opfs.html?$2" >/dev/null 2>&1 &
  browser=$!
}
wait_file() {
  n=0
  until [ -f "$1" ]; do
    n=$((n + 1))
    [ "$n" -gt 600 ] && { echo "quá giờ chờ $1" >&2; return 1; }
    sleep 0.1
  done
  sleep 0.2
}

for m in inplace writable swap; do
  profile=$(mktemp -d "${TMPDIR:-/tmp}/faibotic-opfs-chrome.XXXXXX")
  for i in $(seq 1 "$rounds"); do
    tag="opfs-$m-$i"
    rm -rf "${out:?}/$tag"
    launch "$profile" "method=$m&phase=write&tag=$tag"
    wait_file "$out/$tag/progress.json"
    # Giết ở thời điểm ngẫu nhiên 0–600 ms sau khi đã ghi được vài lần.
    sleep "0.$(od -An -N2 -tu2 /dev/urandom | awk '{printf "%03d", $1 % 600}')"
    /bin/kill -9 -- "-$browser" 2>/dev/null || true
    sleep 0.5
    browser=
    launch "$profile" "method=$m&phase=check&tag=$tag"
    wait_file "$out/$tag/check.json"
    /bin/kill -9 -- "-$browser" 2>/dev/null || true
    sleep 0.3
    browser=
    cat "$out/$tag/check.json"; echo
  done
  tag="opfs-$m-bench"
  rm -rf "${out:?}/$tag"
  launch "$profile" "method=$m&phase=bench&tag=$tag"
  wait_file "$out/$tag/bench.json"
  /bin/kill -9 -- "-$browser" 2>/dev/null || true
  browser=
  rm -rf "$profile"
done

node -e '
const fs = require("fs"), out = process.argv[1], rounds = Number(process.argv[2]);
const sum = {};
for (const m of ["inplace", "writable", "swap"]) {
  const checks = [];
  for (let i = 1; i <= rounds; i++) checks.push(JSON.parse(fs.readFileSync(`${out}/opfs-${m}-${i}/check.json`, "utf8")));
  const bench = JSON.parse(fs.readFileSync(`${out}/opfs-${m}-bench/bench.json`, "utf8"));
  sum[m] = {
    rounds, intact: checks.filter((c) => c.intact).length,
    torn: checks.filter((c) => !c.intact).map((c) => ({ size: c.size, values: c.values.length })),
    leftovers: [...new Set(checks.flatMap((c) => c.entries.filter((e) => e !== "f.bin")))],
    errors: checks.filter((c) => c.error).map((c) => c.error),
    mbPerS: bench.mbPerS, msP50: bench.msP50, msMax: bench.msMax, userAgent: bench.userAgent,
  };
}
fs.writeFileSync(`${out}/opfs-summary.json`, JSON.stringify(sum, null, 2) + "\n");
console.log(JSON.stringify(sum, null, 2));
' "$out" "$rounds"
