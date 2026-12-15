#!/bin/sh
# SPDX-License-Identifier: Apache-2.0
# Dataset SO-101 tổng hợp bản 1 (WP-309, T3.10): quỹ đạo Tự xếp của cảnh tabletop → LeRobotDataset 0.6.1.
# Dùng: sh tools/compat/synth/build.sh [thư mục ra=tools/compat/synth/out] [số episode=30] [seed đầu=1]
# COMPAT_PYTHON trỏ tới python của môi trường có lerobot==0.6.1.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
out=${1:-$here/out}
episodes=${2:-30}
seed=${3:-1}
py=${COMPAT_PYTHON:-python3}
node "$here/export-trajectories.ts" "$out/trajectories" "$episodes" "$seed"
(cd "$here/.." && "$py" -m synth.write_dataset "$out/trajectories" "$out/dataset")
du -sh "$out/dataset"
