#!/bin/sh
# SPDX-License-Identifier: Apache-2.0
# Test SIM.1–SIM.4 của tools/sim-m1lite: ruff, rồi pytest. COMPAT_PYTHON trỏ tới python có lerobot==0.6.1, pytest,
# ruff; script tự cài requirements.txt nếu thiếu mujoco. Cần .cache/m1.xml (python mjcf.py) hoặc FAIBOT_M1_REPO.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
py=${COMPAT_PYTHON:-python3}
"$py" -c 'import mujoco' 2>/dev/null || "$py" -m pip install -q -r "$here/requirements.txt"
[ -f "$here/.cache/m1.xml" ] || (cd "$here" && "$py" mjcf.py)
printf '== ruff\n'
(cd "$here" && "$py" -m ruff check . && "$py" -m ruff format --check .)
printf '== pytest\n'
(cd "$here" && "$py" -m pytest -s "$@")
