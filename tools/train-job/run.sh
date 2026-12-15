#!/bin/sh
# SPDX-License-Identifier: Apache-2.0
# Test kịch bản job train (T4.1, T4.3, phần Python của T4.4) bằng LeRobot 0.6.1 thật, không gọi Hub.
# COMPAT_PYTHON trỏ tới python có lerobot==0.6.1, pytest, ruff. Đối số thêm chuyển cho pytest
# (ví dụ `-m "not slow"` để bỏ lần train 200 bước).
set -eu
here=$(cd "$(dirname "$0")" && pwd)
py=${COMPAT_PYTHON:-python3}
printf '== ruff\n'
(cd "$here" && "$py" -m ruff check . && "$py" -m ruff format --check .)
printf '== manifest\n'
node "$here/manifest.mjs" --check
printf '== pytest\n'
(cd "$here" && "$py" -m pytest -s "$@")
