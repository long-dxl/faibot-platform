#!/bin/sh
# SPDX-License-Identifier: Apache-2.0
# Bộ đối chiếu TS ↔ LeRobot 0.6.1: ruff, sinh ca thử bằng TS, pytest so với LeRobot Python.
# COMPAT_PYTHON trỏ tới python của môi trường có lerobot==0.6.1, pytest, ruff (không tự tạo venv).
set -eu
here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../.." && pwd)
py=${COMPAT_PYTHON:-python3}

cases=$(mktemp -d "${TMPDIR:-/tmp}/faibotic-compat.XXXXXX")
trap 'rm -rf "$cases"' EXIT INT TERM

printf '== ruff\n'
(cd "$here" && "$py" -m ruff check . && "$py" -m ruff format --check .)

printf '== tsc: tools/compat/synth\n'
(cd "$root" && pnpm -s exec tsc --noEmit -p tools/compat/synth/tsconfig.json)

printf '== TS: sinh ca thử\n'
(cd "$root" && COMPAT_CASES_DIR=$cases pnpm -s vitest run --project @faibotic/lerobot-compat test/compat-emit.test.ts test/dataset-v3.test.ts test/recovery.test.ts test/writer-stats.test.ts test/recorder.test.ts test/m1-dataset.test.ts test/m1-lite-dataset.test.ts)

# macOS: torchcodec mượn FFmpeg của PyAV nếu FFmpeg hệ thống không hợp (faibotic_compat/ffshim.py).
eval "$(cd "$here" && "$py" -m faibotic_compat.ffshim)"

printf '== pytest (LeRobot Python)\n'
(cd "$here" && COMPAT_CASES_DIR=$cases "$py" -m pytest -s "$@")

# Plugin LeRobot của Faibot M1 bản gọn: cùng môi trường lerobot==0.6.1, không cần cài gói (pythonpath=src).
printf '== plugin faibot_m1_lite (ruff, pytest)\n'
plugin="$root/python/lerobot-robot-faibot-m1-lite"
(cd "$plugin" && "$py" -m ruff check . && "$py" -m ruff format --check . && "$py" -m pytest)
