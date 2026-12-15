#!/bin/sh
# SPDX-License-Identifier: Apache-2.0
# Kiểm policy-bridge: ruff, mypy strict, pytest (T6.0, T6.1a, T6.5, T6.6 và đối chiếu LeRobot 0.6.1).
# BRIDGE_PYTHON: python có các gói trong pyproject.toml (mặc định .venv ở gốc repo). Test cần lerobot==0.6.1
# tự bỏ qua, có ghi lý do, nếu môi trường không có lerobot.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../.." && pwd)
py=${BRIDGE_PYTHON:-$root/.venv/bin/python}
cd "$here"
printf '== ruff\n'
"$py" -m ruff check .
"$py" -m ruff format --check .
printf '== mypy\n'
"$py" -m mypy
printf '== pytest\n'
"$py" -m pytest "$@"
