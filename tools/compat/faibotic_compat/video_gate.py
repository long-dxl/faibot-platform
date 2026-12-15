# SPDX-License-Identifier: Apache-2.0
"""Cổng video của dataset v3 (T3.0, dùng lại ở T3.1, T3.4): mp4 do web ghi có đọc được như LeRobot 0.6.1.

Một file đạt khi: PyAV và torchcodec giải mã đủ số khung như nhau; timestamp khung i lệch ≤ 1/fps so
với i/fps; keyframe đúng GOP (khung i là keyframe khi và chỉ khi i % gop == 0); `decode_video_frames` của
LeRobot lấy được mọi khung theo `i/fps` với dung sai mặc định của `LeRobotDataset` (1e-4 s) bằng
cả hai backend; `get_video_info` trả đủ khoá `video.*` cho `info.json`.
Chạy: `$COMPAT_PYTHON -m faibotic_compat.video_gate <file.mp4|thư mục> --fps 30 --gop 2 [--json out.json]`.
"""

from __future__ import annotations

import argparse
import json
from pathlib import Path
from typing import Any

import av
from lerobot.datasets.video_utils import decode_video_frames, get_video_info

TOLERANCE_S = 1e-4  # `LeRobotDataset.tolerance_s` mặc định


def probe_pyav(path: Path) -> dict[str, Any]:
    """Khung, timestamp, keyframe theo PyAV (demux gói, rồi giải mã)."""
    with av.open(str(path)) as c:
        stream = c.streams.video[0]
        keys: list[bool] = []
        pts: list[float] = []
        for packet in c.demux(stream):
            if packet.size == 0:
                continue
            keys.append(bool(packet.is_keyframe))
        c.seek(0)
        for frame in c.decode(video=0):
            pts.append(float(frame.time))
        return {
            "codec": stream.codec.canonical_name,
            "pix_fmt": stream.pix_fmt,
            "width": stream.width,
            "height": stream.height,
            "frames": len(pts),
            "pts": pts,
            "keyframes_by_decode_order": keys,
        }


def probe_torchcodec(path: Path) -> dict[str, Any]:
    """Khung và timestamp theo torchcodec."""
    from torchcodec.decoders import VideoDecoder

    d = VideoDecoder(str(path))
    n = len(d)
    batch = d.get_frames_in_range(0, n)
    return {"frames": n, "pts": [float(x) for x in batch.pts_seconds.tolist()]}


def check(path: Path, fps: int, gop: int) -> dict[str, Any]:
    """Chạy toàn bộ cổng cho một file; `ok` là kết luận, các trường khác là số đo."""
    problems: list[str] = []
    pa = probe_pyav(path)
    try:
        tc: dict[str, Any] | None = probe_torchcodec(path)
    except Exception as e:  # torchcodec không nạp được là trượt cổng, ghi rõ lý do
        tc = None
        problems.append(f"torchcodec lỗi: {e!r}")
    n = pa["frames"]
    if tc is not None and tc["frames"] != n:
        problems.append(f"số khung PyAV {n} != torchcodec {tc['frames']}")
    max_ts_err = max((abs(t - i / fps) for i, t in enumerate(pa["pts"])), default=0.0)
    if tc is not None:
        max_ts_err = max(max_ts_err, *(abs(t - i / fps) for i, t in enumerate(tc["pts"])))
    if max_ts_err > 1 / fps:
        problems.append(f"timestamp lệch {max_ts_err:.6f} s > 1/fps")
    keys = pa["keyframes_by_decode_order"]
    bad_keys = [i for i, k in enumerate(keys) if k != (i % gop == 0)]
    if bad_keys:
        problems.append(f"keyframe sai GOP ở {len(bad_keys)} khung, ví dụ {bad_keys[:5]}")
    lerobot_ok: dict[str, bool] = {}
    for backend in ("pyav", "torchcodec"):
        try:
            frames = decode_video_frames(path, [i / fps for i in range(n)], TOLERANCE_S, backend=backend)
            lerobot_ok[backend] = int(frames.shape[0]) == n
        except Exception as e:  # ghi lỗi của LeRobot, không dừng cả bảng
            lerobot_ok[backend] = False
            problems.append(f"decode_video_frames({backend}) lỗi: {type(e).__name__}: {str(e)[:200]}")
    info = get_video_info(path)
    for key in ("video.height", "video.width", "video.codec", "video.pix_fmt", "video.fps", "video.channels"):
        if key not in info:
            problems.append(f"get_video_info thiếu {key}")
    if info.get("video.fps") != fps:
        problems.append(f"video.fps {info.get('video.fps')} != {fps}")
    size = path.stat().st_size
    duration = n / fps if n else 0.0
    return {
        "file": path.name,
        "ok": not problems,
        "problems": problems,
        "frames": n,
        "frames_torchcodec": None if tc is None else tc["frames"],
        "max_ts_err_s": max_ts_err,
        "keyframes": sum(keys),
        "lerobot_decode": lerobot_ok,
        "video_info": info,
        "bytes": size,
        "kbps": round(size * 8 / duration / 1000, 1) if duration else None,
    }


def main() -> None:
    """CLI: kiểm một file hoặc mọi mp4 trong thư mục, in bảng, ghi JSON nếu cần; thoát 1 nếu có file trượt."""
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("path", type=Path)
    ap.add_argument("--fps", type=int, default=30)
    ap.add_argument("--gop", type=int, default=2)
    ap.add_argument("--json", type=Path, default=None)
    args = ap.parse_args()
    files = sorted(args.path.glob("*.mp4")) if args.path.is_dir() else [args.path]
    rows = [check(f, args.fps, args.gop) for f in files]
    for r in rows:
        mark = "đạt" if r["ok"] else "TRƯỢT"
        print(
            f"{r['file']}: {mark}; {r['frames']} khung, keyframe {r['keyframes']}, "
            f"lệch ts {r['max_ts_err_s']:.2e} s, "
            f"{r['video_info'].get('video.codec')} {r['video_info'].get('video.pix_fmt')}, {r['kbps']} kbps"
            + ("" if r["ok"] else f"; {r['problems']}")
        )
    if args.json is not None:
        args.json.write_text(
            json.dumps(rows, indent=2, ensure_ascii=False, default=str) + "\n", encoding="utf-8"
        )
    raise SystemExit(0 if rows and all(r["ok"] for r in rows) else 1)


if __name__ == "__main__":
    main()
