#!/bin/sh
# SPDX-License-Identifier: Apache-2.0
# Đối chiếu bus Feetech với LeRobot 0.6.1: ruff, fixture còn trùng LeRobot, (WP-104) Python ↔ bus ảo qua pty.
# COMPAT_PYTHON trỏ tới python của môi trường có lerobot==0.6.1, pytest, ruff.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
compat=$(cd "$here/.." && pwd)
py=${COMPAT_PYTHON:-python3}

printf '== ruff (bus)\n'
(cd "$compat" && "$py" -m ruff check bus && "$py" -m ruff format --check bus)

printf '== pytest (bus)\n'
(cd "$compat" && "$py" -m pytest bus/tests "$@")
