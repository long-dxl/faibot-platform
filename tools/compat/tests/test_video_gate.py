# SPDX-License-Identifier: Apache-2.0
"""Cổng video (T3.0): file đúng GOP đạt, file sai GOP trượt. File mẫu mã hoá bằng PyAV (libx264)."""

from __future__ import annotations

from pathlib import Path

import av
import numpy as np

from faibotic_compat.video_gate import check


def encode(path: Path, gop: int, frames: int = 20, fps: int = 30) -> Path:
    """mp4 H.264 nhỏ 64x48, keyframe mỗi `gop` khung."""
    with av.open(str(path), "w") as c:
        s = c.add_stream("libx264", rate=fps)
        s.width, s.height, s.pix_fmt = 64, 48, "yuv420p"
        s.codec_context.gop_size = gop
        s.codec_context.options = {"bf": "0", "sc_threshold": "0", "keyint_min": str(gop)}
        for i in range(frames):
            img = np.full((48, 64, 3), (i * 12) % 256, dtype=np.uint8)
            for p in s.encode(av.VideoFrame.from_ndarray(img, format="rgb24")):
                c.mux(p)
        for p in s.encode():
            c.mux(p)
    return path


def test_gate_passes_g2(tmp_path: Path) -> None:
    """GOP 2: đủ khung, đúng timestamp, keyframe ở khung chẵn, LeRobot giải mã được bằng hai backend."""
    r = check(encode(tmp_path / "g2.mp4", 2), fps=30, gop=2)
    assert r["ok"], r["problems"]
    assert r["frames"] == 20
    assert r["keyframes"] == 10


def test_gate_rejects_wrong_gop(tmp_path: Path) -> None:
    """GOP 4 khi cổng đòi 2: trượt vì keyframe sai."""
    r = check(encode(tmp_path / "g4.mp4", 4), fps=30, gop=2)
    assert not r["ok"]
    assert any("keyframe" in p for p in r["problems"])
