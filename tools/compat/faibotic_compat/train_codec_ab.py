# SPDX-License-Identifier: Apache-2.0
"""WP-307: train thử ACT trên CPU với cùng dữ liệu tổng hợp, video H.264 và AV1, so loss và thời gian.

Dataset H.264 do LeRobot 0.6.1 ghi (`rgb_encoder` h264, như codec Studio ghi), bản AV1 do
`faibotic_compat.transcode` chuyển. Ảnh mang tín hiệu: vị trí khối màu là hàm của action, để loss phụ thuộc
vào ảnh giải mã. Cùng seed, cùng tham số, `lerobot-train` nguyên bản; backbone không tải trọng số tiền huấn
luyện (không tải mạng). Không dùng GPU, không gọi Hub.

Chạy: `$COMPAT_PYTHON -m faibotic_compat.train_codec_ab <thư mục làm việc> [--steps 200] [--batch 8]`.
Kết quả: `<thư mục>/ab.json`.
"""

from __future__ import annotations

import argparse
import json
import re
import subprocess
import sys
import time
from pathlib import Path
from typing import Any

import numpy as np
from lerobot.configs.video import RGBEncoderConfig
from lerobot.datasets.lerobot_dataset import LeRobotDataset

from faibotic_compat.transcode import transcode_dataset

REPO = "faibotic/codec-ab"
W, H, FPS = 128, 96, 30
MOTORS = ["shoulder_pan", "shoulder_lift", "elbow_flex", "wrist_flex", "wrist_roll", "gripper"]
_METRIC = re.compile(r"step:(\d+(?:\.\d+)?)([KMB]?)\s.*?loss:([0-9.]+).*?data_s:([0-9.]+)")
_SUFFIX = {"": 1, "K": 1e3, "M": 1e6, "B": 1e9}


def build_h264(root: Path, episodes: int, frames: int, seed: int = 307) -> None:
    """Dataset tổng hợp: khối màu chạy theo quỹ đạo sin; state, action là toạ độ khối (độ)."""
    rng = np.random.default_rng(seed)
    names = [f"{m}.pos" for m in MOTORS]
    ds = LeRobotDataset.create(
        REPO,
        fps=FPS,
        root=root,
        robot_type="so_follower",
        features={
            "action": {"dtype": "float32", "shape": (6,), "names": names},
            "observation.state": {"dtype": "float32", "shape": (6,), "names": names},
            "observation.images.up": {
                "dtype": "video",
                "shape": (H, W, 3),
                "names": ["height", "width", "channels"],
            },
        },
        rgb_encoder=RGBEncoderConfig(vcodec="h264"),
    )
    y, x = np.mgrid[0:H, 0:W]
    for _ in range(episodes):
        phase = rng.uniform(0, 2 * np.pi, size=6)
        for i in range(frames):
            t = i / FPS
            state = (np.sin(t * 1.5 + phase) * 60).astype(np.float32)
            action = (np.sin((t + 1 / FPS) * 1.5 + phase) * 60).astype(np.float32)
            cx = int((state[0] / 60 + 1) / 2 * (W - 24))
            cy = int((state[1] / 60 + 1) / 2 * (H - 24))
            img = np.stack([(x + i) % 256, (y * 2) % 256, np.full_like(x, 90)], axis=-1).astype(np.uint8)
            img[cy : cy + 24, cx : cx + 24] = (230, 40, 40)
            ds.add_frame(
                {"action": action, "observation.state": state, "observation.images.up": img, "task": "track"}
            )
        ds.save_episode()
    ds.finalize()


def train(root: Path, out: Path, steps: int, batch: int, seed: int) -> dict[str, Any]:
    exe = Path(sys.executable).with_name("lerobot-train")
    cmd = [
        str(exe),
        "--policy.type=act",
        "--policy.device=cpu",
        "--policy.pretrained_backbone_weights=null",
        "--policy.push_to_hub=false",
        f"--dataset.repo_id={REPO}",
        f"--dataset.root={root}",
        "--dataset.video_backend=pyav",
        f"--output_dir={out}",
        f"--steps={steps}",
        f"--batch_size={batch}",
        "--num_workers=0",
        f"--log_freq={max(1, steps // 20)}",
        "--save_checkpoint=false",
        "--wandb.enable=false",
        f"--seed={seed}",
        "--job_name=codec-ab",
    ]
    t0 = time.monotonic()
    p = subprocess.run(cmd, capture_output=True, text=True, timeout=7200, check=False)
    wall = time.monotonic() - t0
    log = p.stdout + p.stderr
    (out.parent / f"{out.name}.log").write_text(log, encoding="utf-8")
    if p.returncode != 0:
        raise RuntimeError(f"lerobot-train thoát mã {p.returncode}; log: {out.parent / (out.name + '.log')}")
    curve: list[tuple[int, float, float]] = []
    for line in log.splitlines():
        m = _METRIC.search(line)
        if m is not None:
            step = round(float(m.group(1)) * _SUFFIX[m.group(2)])
            curve.append((step, float(m.group(3)), float(m.group(4))))
    if len(curve) < 3:
        raise RuntimeError("không đọc được loss từ log lerobot-train")
    last = [c[1] for c in curve[-3:]]
    return {
        "wall_s": round(wall, 1),
        "first_loss": curve[0][1],
        "final_loss_mean3": float(np.mean(last)),
        "data_s_max": max(c[2] for c in curve),
        "curve": curve,
    }


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("workdir", type=Path)
    ap.add_argument("--steps", type=int, default=200)
    ap.add_argument("--batch", type=int, default=8)
    ap.add_argument("--episodes", type=int, default=10)
    ap.add_argument("--frames", type=int, default=90)
    ap.add_argument("--seed", type=int, default=1000)
    a = ap.parse_args()
    a.workdir.mkdir(parents=True, exist_ok=False)
    h264 = a.workdir / "h264"
    av1 = a.workdir / "av1"
    build_h264(h264, a.episodes, a.frames)
    tr = transcode_dataset(h264, av1)
    result: dict[str, Any] = {"steps": a.steps, "batch": a.batch, "transcode": tr}
    for name, root in (("h264", h264), ("av1", av1)):
        result[name] = train(root, a.workdir / f"out-{name}", a.steps, a.batch, a.seed)
        print(name, {k: v for k, v in result[name].items() if k != "curve"}, flush=True)
    h, v = result["h264"]["final_loss_mean3"], result["av1"]["final_loss_mean3"]
    result["final_loss_rel_diff"] = abs(h - v) / max(h, 1e-9)
    (a.workdir / "ab.json").write_text(json.dumps(result, indent=2), encoding="utf-8")
    print(json.dumps({k: result[k] for k in ("steps", "batch", "transcode", "final_loss_rel_diff")}))


if __name__ == "__main__":
    main()
