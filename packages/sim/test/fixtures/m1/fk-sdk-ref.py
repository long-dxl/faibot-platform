# SPDX-License-Identifier: Apache-2.0
"""Sinh fk-sdk.ref.json: mẫu FK tâm kẹp từ SDK Python của repo robot ở một commit, để test FK của core so với SDK.

Dùng: python3 -I fk-sdk-ref.py <đường dẫn repo robot> <commit> > fk-sdk.ref.json && prettier --write fk-sdk.ref.json
Chỉ đọc repo robot (git cat-file theo commit, không đọc cây làm việc). Chép spec.py và kinematics.py vào thư mục tạm
dưới gói rỗng `faibotic` (không nạp robot.py). CHẠY MÃ của repo robot: chỉ dùng với repo tin cậy.
"""
from __future__ import annotations

import hashlib
import importlib
import json
import math
import random
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

FILES = ("sdk/faibotic/spec.py", "sdk/faibotic/kinematics.py")
ARM = ("pan", "shoulder", "elbow", "wrist_flex", "wrist_yaw", "wrist_roll")  # 6+1 (v0.5)


def main() -> None:
    repo, rev = sys.argv[1], sys.argv[2]
    commit = subprocess.check_output(["git", "-C", repo, "rev-parse", "--verify", f"{rev}^{{commit}}"], text=True).strip()
    tmp = Path(tempfile.mkdtemp(prefix="m1-fk-"))
    pkg = tmp / "faibotic"
    pkg.mkdir()
    (pkg / "__init__.py").write_text("")
    sha: dict[str, str] = {}
    for f in FILES:
        buf = subprocess.check_output(["git", "-C", repo, "cat-file", "blob", f"{commit}:{f}"])
        sha[f] = hashlib.sha256(buf).hexdigest()
        (pkg / Path(f).name).write_bytes(buf)
    sys.path.insert(0, str(tmp))
    spec = importlib.import_module("faibotic.spec")
    kin = importlib.import_module("faibotic.kinematics")

    rng = random.Random(20261123)
    samples = []

    def add(side: str, q: list[float], lift: float) -> None:
        p, pitch = kin.arm_fk(q, side)
        w = kin.arm_mount(side, lift) + p
        samples.append({"side": side, "lift": lift, "q": q, "tcp_m": [float(x) for x in w], "pitch": float(pitch)})

    for side in ("left", "right"):
        add(side, [0.0] * len(ARM), 0.0)
        add(side, [spec.HOME_ARM[j] for j in ARM], 0.0)
        # cuộn riêng: TCP lệch trục cuộn phải quay theo góc cuộn
        for d in (-160, -90, -45, 45, 90, 160):
            add(side, [0.0, 0.0, 0.0, 0.0, 0.0, math.radians(d)], 0.25)
        # yaw riêng (gập 0 và gập 30): trục yaw vuông góc trục gập và trục cuộn, cùng dấu hai tay
        for flex in (0.0, 30.0):
            for d in (-81, -45, 45, 80):
                add(side, [0.0, 0.0, 0.0, math.radians(flex), math.radians(d), 0.0], 0.1)
        for _ in range(150):
            q = [rng.uniform(*spec.ARM_LIMITS[j]) for j in ARM]
            add(side, q, rng.uniform(*spec.LIFT_RANGE))
    out = {
        "source": {"repo": "faibotic-m1", "commit": commit, "sha256": sha,
                   "fn": "kinematics.arm_mount(side, lift) + kinematics.arm_fk(q, side)[0]"},
        "joints": list(ARM),
        "samples": samples,
    }
    shutil.rmtree(tmp, ignore_errors=True)
    json.dump(out, sys.stdout, indent=1)
    sys.stdout.write("\n")


if __name__ == "__main__":
    main()
