# SPDX-License-Identifier: Apache-2.0
"""Chuyển mã video của một dataset LeRobot v3.0 sang AV1 (WP-307), để gộp với dataset do LeRobot Python ghi.

Studio ghi H.264 (ADR 0008 mục 6); LeRobot 0.6.1 mặc định `libsvtav1`. Công cụ này đọc từng mp4 bằng PyAV,
đổi mỗi khung sang RGB như LeRobot đọc ảnh, rồi mã hoá lại đúng cách `encode_video_frames` của LeRobot 0.6.1
(`RGBEncoderConfig()` mặc định: libsvtav1, yuv420p, g=2, crf=30, preset mặc định của LeRobot). Khối `info`
của mỗi đặc trưng video trong `info.json` ghi lại bằng `get_video_info(..., video_encoder=...)` của LeRobot.
Parquet, tasks, episodes giữ nguyên; `to_timestamp` của `meta/episodes` phải trùng độ dài luồng mới.
`stats.json` (nếu có) giữ nguyên: stats ảnh tính trên khung H.264, lệch nhỏ so với khung AV1.

Chạy: `$COMPAT_PYTHON -m faibotic_compat.transcode <nguồn> <đích> [--crf 30] [--preset N] [--threads N]`.
"""

from __future__ import annotations

import argparse
import json
import shutil
from pathlib import Path
from typing import Any

import av
import pyarrow.parquet as pq
from lerobot.configs.video import RGBEncoderConfig, VideoEncoderConfig
from lerobot.datasets.video_utils import get_video_duration_in_s, get_video_info

DURATION_TOL_S = 1e-6


def transcode_video(src: Path, dst: Path, fps: int, encoder: VideoEncoderConfig, threads: int | None) -> int:
    """Mã hoá lại một mp4; trả số khung. Cấu hình luồng như `encode_video_frames` của LeRobot 0.6.1."""
    dst.parent.mkdir(parents=True, exist_ok=True)
    options = encoder.get_codec_options(threads, as_strings=True)
    n = 0
    with av.open(str(src), "r") as inp, av.open(str(dst), "w") as out:
        in_stream = inp.streams.video[0]
        stream = out.add_stream(encoder.vcodec, fps, options=options)
        stream.pix_fmt = encoder.pix_fmt
        stream.width = in_stream.width
        stream.height = in_stream.height
        for frame in inp.decode(in_stream):
            rgb = av.VideoFrame.from_ndarray(frame.to_ndarray(format="rgb24"), format="rgb24")
            for packet in stream.encode(rgb):
                out.mux(packet)
            n += 1
        for packet in stream.encode():
            out.mux(packet)
    return n


def transcode_dataset(
    src: Path,
    dst: Path,
    *,
    encoder: VideoEncoderConfig | None = None,
    threads: int | None = None,
) -> dict[str, Any]:
    """Chép dataset `src` sang `dst` (chưa có), mã hoá lại mọi mp4. Trả tóm tắt (số file, khung, byte)."""
    if dst.exists():
        raise FileExistsError(f"đích đã có: {dst}")
    enc = encoder if encoder is not None else RGBEncoderConfig()
    info: dict[str, Any] = json.loads((src / "meta/info.json").read_text(encoding="utf-8"))
    fps = int(info["fps"])
    keys = [k for k, f in info["features"].items() if f["dtype"] == "video"]
    # Mọi thứ trừ video và file nội bộ của Studio.
    shutil.copytree(src, dst, ignore=shutil.ignore_patterns("videos", ".faibotic"))
    episodes = pq.read_table(src / "meta/episodes").to_pylist()
    summary: dict[str, Any] = {"files": 0, "frames": 0, "src_bytes": 0, "dst_bytes": 0, "vcodec": enc.vcodec}
    for ep in episodes:
        for key in keys:
            rel = Path(
                f"videos/{key}/chunk-{ep[f'videos/{key}/chunk_index']:03d}/"
                f"file-{ep[f'videos/{key}/file_index']:03d}.mp4"
            )
            if (dst / rel).exists():
                continue  # nhiều episode chung một file (dataset do LeRobot ghi)
            n = transcode_video(src / rel, dst / rel, fps, enc, threads)
            summary["files"] += 1
            summary["frames"] += n
            summary["src_bytes"] += (src / rel).stat().st_size
            summary["dst_bytes"] += (dst / rel).stat().st_size
    # `to_timestamp` của mỗi episode phải nằm trong luồng mới (LeRobot: from + get_video_duration_in_s).
    for ep in episodes:
        for key in keys:
            rel = (
                f"videos/{key}/chunk-{ep[f'videos/{key}/chunk_index']:03d}/"
                f"file-{ep[f'videos/{key}/file_index']:03d}.mp4"
            )
            dur = get_video_duration_in_s(dst / rel)
            if ep[f"videos/{key}/to_timestamp"] > dur + DURATION_TOL_S:
                raise ValueError(f"{rel}: to_timestamp {ep[f'videos/{key}/to_timestamp']} > độ dài {dur}")
    for key in keys:
        ep0 = episodes[0]
        rel = (
            f"videos/{key}/chunk-{ep0[f'videos/{key}/chunk_index']:03d}/"
            f"file-{ep0[f'videos/{key}/file_index']:03d}.mp4"
        )
        info["features"][key]["info"] = get_video_info(dst / rel, video_encoder=enc)
    # `write_json` của LeRobot: indent=4, ensure_ascii=False.
    with open(dst / "meta/info.json", "w", encoding="utf-8") as f:
        json.dump(info, f, indent=4, ensure_ascii=False)
    return summary


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("src", type=Path)
    ap.add_argument("dst", type=Path)
    ap.add_argument("--crf", type=int, default=None, help="mặc định của LeRobot (30)")
    ap.add_argument("--preset", type=int, default=None, help="mặc định của LeRobot cho libsvtav1")
    ap.add_argument("--threads", type=int, default=None)
    a = ap.parse_args()
    kw: dict[str, Any] = {}
    if a.crf is not None:
        kw["crf"] = a.crf
    if a.preset is not None:
        kw["preset"] = a.preset
    print(json.dumps(transcode_dataset(a.src, a.dst, encoder=RGBEncoderConfig(**kw), threads=a.threads)))


if __name__ == "__main__":
    main()
