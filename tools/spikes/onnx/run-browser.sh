#!/bin/sh
# SPDX-License-Identifier: Apache-2.0
# Đo ACT ONNX trong Chrome headless (worker, CSP của Studio, không COOP/COEP).
# Dùng:  sh run-browser.sh <thư mục ra của export_act.py>
# Kết quả: out/bench-<model>-<ep>.json
set -eu
here=$(cd "$(dirname "$0")" && pwd)
src=$1
chrome=${CHROME:-"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"}
mkdir -p "$here/public/models" "$here/public/samples" "$here/out"
ln -sf "$src/act_fp32.onnx" "$here/public/models/act_fp32.onnx"
ln -sf "$src/act_fp16.onnx" "$here/public/models/act_fp16.onnx"
cp "$src"/samples/* "$here/public/samples/"
cd "$here"
pnpm -s build
pnpm -s preview >/dev/null 2>&1 &
srv=$!
trap 'kill $srv 2>/dev/null || true' EXIT
sleep 3
profile=$(mktemp -d)
for case in ${CASES:-"fp32:webgpu fp16:webgpu fp32:wasm"}; do
  case=$(echo "$case" | tr : " ")
  set -- $case
  rm -f "out/bench-$1-$2.json"
  n=100
  [ "$2" = wasm ] && n=20
  "$chrome" --headless=new --no-first-run --user-data-dir="$profile" \
    "http://localhost:5182/?model=$1&ep=$2&n=$n" >/dev/null 2>&1 &
  pid=$!
  i=0
  while [ ! -s "out/bench-$1-$2.json" ] && [ $i -lt 600 ]; do sleep 1; i=$((i + 1)); done
  kill $pid 2>/dev/null || true
  wait $pid 2>/dev/null || true
  cat "out/bench-$1-$2.json" 2>/dev/null || echo "{\"model\":\"$1\",\"ep\":\"$2\",\"error\":\"hết giờ\"}"
done
rm -rf "$profile"
