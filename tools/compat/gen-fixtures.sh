#!/bin/sh
# SPDX-License-Identifier: Apache-2.0
# Sinh lại mọi fixture chiều Python → TS bằng LeRobot 0.6.1 rồi định dạng bằng prettier của repo.
# COMPAT_PYTHON trỏ tới python của môi trường có lerobot==0.6.1. pytest kiểm fixture đã commit
# trùng kết quả của lệnh này (`test_fixture_is_current_*`).
set -eu
here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../.." && pwd)
py=${COMPAT_PYTHON:-python3}
(cd "$here" && "$py" -m faibotic_compat.gen_fixtures)
(cd "$root" && pnpm exec prettier --log-level warn --write tools/compat/fixtures)
