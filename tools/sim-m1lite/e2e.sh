#!/bin/sh
# SPDX-License-Identifier: Apache-2.0
# E2E một lệnh (DoD 4 M1 bản gọn): sinh demo sim → lerobot-train ACT (CPU) → export_act.py → rollout ONNX trên sim
# → in tỉ lệ thành công Pick & place. Không gọi Hub, không job trả phí, không token.
#
#   COMPAT_PYTHON=<python có lerobot[training]==0.6.1> sh tools/sim-m1lite/e2e.sh
#
# Biến (mặc định là dry-run vài phút): EPISODES=10 TRAIN_STEPS=20 EVAL_EPISODES=10 BATCH=8 OUT=<thư mục>.
# Train thật trên CPU: EPISODES=40 TRAIN_STEPS=3000 EVAL_EPISODES=20.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
core=$(cd "$here/../.." && pwd)
py=${COMPAT_PYTHON:-python3}
out=${OUT:-$here/out/e2e}
episodes=${EPISODES:-10}
steps=${TRAIN_STEPS:-20}
eval_eps=${EVAL_EPISODES:-10}
batch=${BATCH:-8}
repo_id=faibotic/sim-m1lite-tram-ban-pickplace

"$py" -c 'import mujoco' 2>/dev/null || "$py" -m pip install -q -r "$here/requirements.txt"
"$py" -c 'import onnx, onnxruntime' 2>/dev/null || "$py" -m pip install -q -r "$core/tools/export-onnx/requirements.txt"
(cd "$here" && "$py" mjcf.py >/dev/null)
rm -rf "$out"
mkdir -p "$out"
t0=$(date +%s)

printf '== 1/4 sinh demo (%s episode)\n' "$episodes"
(cd "$here" && "$py" gen_demos.py --root "$out/dataset" --episodes "$episodes")

logf=100; [ "$steps" -ge 100 ] || logf=5
printf '== 2/4 train ACT %s bước, CPU\n' "$steps"
"$py" -m lerobot.scripts.lerobot_train \
  --dataset.repo_id=$repo_id --dataset.root="$out/dataset" \
  --policy.type=act --policy.device=cpu --policy.push_to_hub=false \
  --policy.pretrained_backbone_weights=null \
  --policy.chunk_size=30 --policy.n_action_steps=10 \
  --policy.dim_model=256 --policy.dim_feedforward=1024 --policy.n_encoder_layers=2 \
  --policy.optimizer_lr=1e-4 --policy.optimizer_lr_backbone=1e-4 \
  --steps="$steps" --batch_size="$batch" --save_freq="$steps" --log_freq="$logf" \
  --num_workers=2 --wandb.enable=false --seed=1000 --output_dir="$out/train" >"$out/train.log" 2>&1 \
  || { tail -30 "$out/train.log"; exit 1; }
grep -E 'loss' "$out/train.log" | tail -2 || true

printf '== 3/4 xuất ONNX\n'
"$py" "$core/tools/export-onnx/export_act.py" \
  --checkpoint "$out/train/checkpoints/last/pretrained_model" \
  --dataset-repo-id $repo_id --dataset-root "$out/dataset" --out "$out/onnx"

printf '== 4/4 chạy policy trên sim (%s episode)\n' "$eval_eps"
(cd "$here" && "$py" rollout.py --model "$out/onnx" --episodes "$eval_eps" --out "$out/rollout.json")
printf 'tổng %s s; báo cáo: %s\n' "$(( $(date +%s) - t0 ))" "$out/rollout.json"
