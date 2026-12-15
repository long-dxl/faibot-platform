#!/bin/sh
# SPDX-License-Identifier: Apache-2.0
# Test T5.3 của tools/export-onnx: ruff, rồi pytest (dataset tổng hợp nhỏ → lerobot-train 2 bước → xuất, kiểm).
# COMPAT_PYTHON trỏ tới python có lerobot==0.6.1, pytest, ruff; script tự cài requirements.txt nếu thiếu.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
py=${COMPAT_PYTHON:-python3}
"$py" -c 'import onnx, onnxruntime' 2>/dev/null || "$py" -m pip install -q -r "$here/requirements.txt"
printf '== ruff\n'
(cd "$here" && "$py" -m ruff check . && "$py" -m ruff format --check .)
printf '== pytest\n'
(cd "$here" && COMPAT_PYTHON=$py "$py" -m pytest -s "$@")
