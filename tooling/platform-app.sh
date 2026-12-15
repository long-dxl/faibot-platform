#!/bin/sh
# SPDX-License-Identifier: Apache-2.0
# Một lệnh dựng Platform bản dùng thử cho web (faibotic.com/platform/app/):
#   sh tooling/platform-app.sh [thư mục đích]
# Thư mục đích mặc định: dist/platform-app-<commit ngắn> (git bỏ qua dist/). Cây làm việc phải sạch để bản build
# khớp đúng commit ghi trong gói. PLATFORM_APP_E2E=1: chạy thêm e2e của bản dùng thử (Chromium) trước khi đóng gói.
set -eu
cd "$(dirname "$0")/.."

if [ -n "$(git status --porcelain)" ] && [ "${PLATFORM_APP_DIRTY:-0}" != "1" ]; then
  echo "platform-app: cây làm việc chưa sạch; commit trước (PLATFORM_APP_DIRTY=1 để bỏ qua khi thử)" >&2
  exit 1
fi
commit=$(git rev-parse HEAD)
short=$(git rev-parse --short=7 HEAD)
out=${1:-dist/platform-app-$short}
dist=apps/studio/node_modules/.platform-app-dist
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

echo "== build (PLATFORM_APP=1)"
rm -rf "$dist"
PLATFORM_APP=1 pnpm --filter @faibotic/studio exec vite build --outDir node_modules/.platform-app-dist --emptyOutDir

if [ "${PLATFORM_APP_E2E:-0}" = "1" ]; then
  echo "== e2e bản dùng thử"
  (cd apps/studio && E2E_PLATFORM=1 pnpm exec playwright test)
fi

echo "== license, SBOM"
node tooling/check-licenses.mjs --notice-out "$tmp/notice-deps.txt"
pnpm --filter @faibotic/studio sbom --sbom-format cyclonedx --sbom-type application --prod \
  --out "$tmp/sbom.cdx.json"

echo "== đóng gói"
node tooling/platform-app-pack.mjs --dist "$dist" --commit "$commit" --sbom "$tmp/sbom.cdx.json" \
  --notice-deps "$tmp/notice-deps.txt" --out "$out"
(cd "$out" && sha256sum -c --quiet SHA256SUMS)
echo "== chữ cấm trong gói (Faibotic Platform, qua cổng USB, Studio hiển thị)"
node tooling/platform-app-pack.mjs --check "$out"
echo "platform-app: xong $out"
