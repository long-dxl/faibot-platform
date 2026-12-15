# SPDX-License-Identifier: Apache-2.0
"""MJCF của trạm bàn: đọc `sim/m1.xml` của robot ở commit ghim, bỏ mesh, ghim trạm, thêm bàn + khối + ô đích.

Repo core không chứa MJCF hay mesh của robot. `fetch()` đọc file bằng `git show <commit>:sim/m1.xml` từ
checkout robot (`FAIBOT_M1_REPO`), kiểm sha256 rồi ghi vào `.cache/` (git bỏ qua). Mọi mesh hiển thị
(lớp `vis`; file STL nằm ở repo robot, không chép vào core) bị bỏ khi dựng cảnh; render dùng hình va chạm
hộp/viên nang có màu.

Từ commit 4aaaa56 MJCF đã có trạm hai tay G1b (hai vai cách 0,475 m, camera đầu chúi 50°), kẹp AM-ARM200
một hàm quay (`<bên>_gripper` 0–1,11701 rad, ngón cố định trên bàn tay) và camera cổ tay phải nhìn ra trước:
sim không ghi đè số nào của robot.
"""

from __future__ import annotations

import hashlib
import os
import subprocess
import xml.etree.ElementTree as ET
from dataclasses import dataclass
from pathlib import Path

HERE = Path(__file__).resolve().parent
CACHE = HERE / ".cache" / "m1.xml"
# Commit của repo robot và sha256 của `sim/m1.xml` tại commit đó (P-L v0.5, GLB-V05-PIN, kẹp AM-ARM200).
M1_COMMIT = "4aaaa56"
M1_PATH = "sim/m1.xml"
M1_SHA256 = "93b96c81120617266d508c7148906294502c56ebcef22f9bb6591363c4d2a111"

SIDES = ("left", "right")
# Khớp MJCF theo thứ tự feature của plugin (shoulder_pan, shoulder_lift, elbow_flex, wrist_flex,
# wrist_roll, gripper).
MJCF_JOINTS = ("pan", "shoulder", "elbow", "wrist_flex", "wrist_roll", "gripper")
# Trạm bàn: không đế, không lift (docs/M1-LITE-lerobot.md mục 1.3).
DROP_JOINTS = ("base_x", "base_y", "base_yaw", "lift", "wheel_0", "wheel_1", "wheel_2")
# Hai ngón của kẹp AM-ARM200: ngón cố định trên bàn tay, ngón trên hàm quay.
FINGER_GEOMS = ("finger_fixed_geom", "finger_jaw_geom")


@dataclass(frozen=True)
class Layout:
    """Hình học cảnh (m): bàn, khối, ô đích. Hình học trạm (vai, camera) lấy nguyên MJCF ghim."""

    table_top: float = 0.25
    table_center: tuple[float, float] = (0.42, 0.0)
    table_half: tuple[float, float] = (0.18, 0.42)
    cube_half: float = 0.015
    cube_center: tuple[float, float] = (0.36, -0.10)
    cube_jitter: float = 0.03
    cube_yaw_jitter_deg: float = 20.0
    target_center: tuple[float, float] = (0.36, -0.27)
    target_half: float = 0.03


def mjcf_sha256(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def fetch(repo: str | None = None) -> Path:
    """Ghi `.cache/m1.xml` từ checkout robot ở commit ghim. Đã có và đúng sha256 thì giữ nguyên."""
    if CACHE.is_file() and mjcf_sha256(CACHE.read_text(encoding="utf-8")) == M1_SHA256:
        return CACHE
    src = repo or os.environ.get("FAIBOT_M1_REPO")
    if not src:
        raise FileNotFoundError(f"thiếu {CACHE}; đặt FAIBOT_M1_REPO tới checkout repo robot rồi chạy lại")
    text = subprocess.run(
        ["git", "-C", src, "show", f"{M1_COMMIT}:{M1_PATH}"], check=True, capture_output=True, text=True
    ).stdout
    if mjcf_sha256(text) != M1_SHA256:
        raise RuntimeError(f"{M1_PATH}@{M1_COMMIT}: sha256 khác bản ghim")
    CACHE.parent.mkdir(parents=True, exist_ok=True)
    CACHE.write_text(text, encoding="utf-8")
    return CACHE


def load_robot_xml() -> str:
    if not CACHE.is_file():
        raise FileNotFoundError(f"thiếu {CACHE}; chạy `python mjcf.py` trên máy có checkout robot")
    text = CACHE.read_text(encoding="utf-8")
    if mjcf_sha256(text) != M1_SHA256:
        raise RuntimeError(f"{CACHE}: sha256 khác bản ghim {M1_COMMIT}")
    return text


def _remove_where(root: ET.Element, pred: object) -> int:
    n = 0
    for parent in root.iter():
        for child in list(parent):
            if pred(child):  # type: ignore[operator]
                parent.remove(child)
                n += 1
    return n


def build_scene(robot_xml: str, layout: Layout = Layout(), fps: int = 30) -> str:
    """MJCF cảnh Pick & place trạm bàn, không mesh nào."""
    root = ET.fromstring(robot_xml)
    asset = root.find("asset")
    assert asset is not None
    for m in list(asset.findall("mesh")):
        asset.remove(m)
    _remove_where(root, lambda e: e.tag == "geom" and (e.get("class") == "vis" or e.get("type") == "mesh"))
    _remove_where(root, lambda e: e.tag == "joint" and e.get("name") in DROP_JOINTS)
    _remove_where(root, lambda e: e.tag in ("position", "velocity") and e.get("joint") in DROP_JOINTS)
    compiler = root.find("compiler")
    if compiler is not None and "meshdir" in compiler.attrib:
        del compiler.attrib["meshdir"]
    # Bước vật lý chia đều chu kỳ điều khiển (30 Hz → 17 bước con).
    opt = root.find("option")
    assert opt is not None
    opt.set("timestep", repr(1.0 / (fps * 17)))

    # Render nhanh trên CPU: không bóng, không khử răng cưa.
    quality = root.find("visual/quality")
    if quality is not None:
        quality.set("shadowsize", "0")
        quality.set("offsamples", "0")
    for light in root.iter("light"):
        light.set("castshadow", "false")
    world = root.find("worldbody")
    assert world is not None
    tx, ty = layout.table_center
    hx, hy = layout.table_half
    th = 0.01
    ET.SubElement(
        world,
        "geom",
        name="floor",
        type="plane",
        size="2 2 0.05",
        material="grid",
        contype="0",
        conaffinity="0",
    )
    ET.SubElement(
        world,
        "geom",
        name="table",
        type="box",
        size=f"{hx} {hy} {th}",
        pos=f"{tx} {ty} {layout.table_top - th}",
        rgba="0.55 0.42 0.30 1",
        friction="1 0.01 0.001",
    )
    gx, gy = layout.target_center
    ET.SubElement(
        world,
        "geom",
        name="target",
        type="box",
        size=f"{layout.target_half} {layout.target_half} 0.0005",
        pos=f"{gx} {gy} {layout.table_top + 0.0005}",
        rgba="0.15 0.7 0.25 1",
        contype="0",
        conaffinity="0",
    )
    cube = ET.SubElement(world, "body", name="cube", pos=f"0.36 -0.10 {layout.table_top + layout.cube_half}")
    ET.SubElement(cube, "freejoint", name="cube")
    c = layout.cube_half
    ET.SubElement(
        cube,
        "geom",
        name="cube",
        type="box",
        size=f"{c} {c} {c}",
        density="500",
        rgba="0.85 0.15 0.12 1",
        friction="1.2 0.01 0.001",
        condim="4",
    )
    ET.SubElement(world, "light", pos=f"{tx} 0 1.4", dir="0 0 -1", diffuse="0.5 0.5 0.5", castshadow="false")
    return ET.tostring(root, encoding="unicode")


if __name__ == "__main__":
    p = fetch()
    print(p, M1_COMMIT, M1_SHA256)
