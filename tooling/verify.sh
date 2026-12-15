#!/bin/sh
# SPDX-License-Identifier: Apache-2.0
# Toàn bộ cổng kiểm của một PR, chạy tại máy theo đúng thứ tự CI.
# VERIFY_OFFLINE=1: bỏ bước cần mạng (pnpm audit).
# SKIP_E2E=1: bỏ bước e2e (Playwright). Bước e2e tự bỏ qua khi Studio chưa có script `e2e`.
# STUDIO_PORT: cổng của vite preview cho e2e; không đặt thì verify tự chọn một cổng trống.
set -eu
cd "$(dirname "$0")/.."

started=$(date +%s)
step() {
  printf '\n== %s\n' "$1"
}

step "install (frozen lockfile)"
pnpm install --frozen-lockfile --prefer-offline --reporter=silent

step "lint"
pnpm -s lint

step "typecheck"
pnpm -s typecheck

step "spdx"
node tooling/check-spdx.mjs

step "unit tests"
pnpm -s test

step "e2e"
if [ "${SKIP_E2E:-0}" = "1" ]; then
  echo "bỏ qua (SKIP_E2E=1)"
elif node -e "const p=require('./apps/studio/package.json');process.exit(p.scripts&&p.scripts.e2e?0:1)" 2>/dev/null; then
  # Nhiều worktree chạy song song: nếu chưa đặt STUDIO_PORT thì lấy một cổng trống thay cho 4173.
  if [ -z "${STUDIO_PORT:-}" ]; then
    STUDIO_PORT=$(node -e "const s=require('net').createServer().listen(0,'127.0.0.1',()=>{console.log(s.address().port);s.close()})")
    export STUDIO_PORT
  fi
  echo "e2e trên cổng $STUDIO_PORT"
  pnpm -s e2e
else
  echo "bỏ qua (Studio chưa có script e2e)"
fi

step "internal files"
sh tooling/check-internal-files.sh

step "dco"
sh tooling/check-dco.sh HEAD

step "secrets"
if command -v gitleaks >/dev/null 2>&1; then
  gitleaks git . --config .gitleaks.toml --redact --no-banner --log-level warn
  sh tooling/test-gitleaks.sh
else
  echo "CẢNH BÁO: chưa cài gitleaks tại máy; CI vẫn chạy bước này."
fi

step "licenses"
node tooling/check-licenses.mjs

step "audit"
if [ "${VERIFY_OFFLINE:-0}" = "1" ]; then
  echo "bỏ qua (VERIFY_OFFLINE=1)"
else
  pnpm audit --audit-level=high
fi

step "bundle"
node tooling/import-graph.mjs
node tooling/bundle-budget.mjs

printf '\nverify ok (%ss)\n' "$(($(date +%s) - started))"
