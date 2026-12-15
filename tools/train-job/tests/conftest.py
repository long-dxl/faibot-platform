# SPDX-License-Identifier: Apache-2.0
"""Dữ liệu chung: dataset tổng hợp bản 1 (WP-309) và cách chạy kịch bản job như trong HF Jobs."""

from __future__ import annotations

import os
import subprocess
import sys
from collections.abc import Mapping
from pathlib import Path

import pytest

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[2]
JOB = ROOT / "tools" / "train-job" / "job" / "train_job.py"
SYNTH_REPO = "faibotic/synth-so101-tabletop-v1"
TOKEN = "hf_testTOKENxxxxxxxxxxxxxxxxxxxxxxxx"


@pytest.fixture(scope="session")
def synth_dataset(tmp_path_factory: pytest.TempPathFactory) -> Path:
    """Dataset SO-101 tổng hợp, 3 episode (seed 1..3), ghi bằng LeRobot 0.6.1."""
    out = tmp_path_factory.mktemp("synth")
    env = dict(os.environ, COMPAT_PYTHON=sys.executable)
    subprocess.run(["sh", str(ROOT / "tools/compat/synth/build.sh"), str(out), "3", "1"], check=True, env=env)
    return out / "dataset"


def job_env(tmp: Path, **over: str) -> dict[str, str]:
    """Biến môi trường như Studio đặt cho job (C15), cộng các biến chỉ dùng khi test."""
    env = {
        "PATH": os.environ.get("PATH", ""),
        "HOME": os.environ.get("HOME", str(tmp)),
        "HF_HUB_OFFLINE": "1",
        "HF_HOME": str(tmp / "hf-home"),
        "HF_TOKEN": TOKEN,
        "FAIBOTIC_JOB_SPEC": "1",
        "FAIBOTIC_POLICY": "act",
        "FAIBOTIC_DATASET": SYNTH_REPO,
        "FAIBOTIC_OUTPUT_REPO": "alice/act-synth",
        "FAIBOTIC_STEPS": "200",
        "FAIBOTIC_BATCH_SIZE": "8",
        "FAIBOTIC_SEED": "1",
        "FAIBOTIC_EXPORT_ONNX": "0",
        "FAIBOTIC_SKIP_INSTALL": "1",
        "FAIBOTIC_WORKDIR": str(tmp / "work"),
        "FAIBOTIC_FAKE_HUB_DIR": str(tmp / "hub"),
        "FAIBOTIC_SCRIPTS_DIR": str(ROOT),
    }
    env.update(over)
    return env


def run_job(env: Mapping[str, str], timeout: float = 1200) -> tuple[int, str]:
    """Chạy kịch bản job; trả mã thoát và toàn bộ log."""
    r = subprocess.run(
        [sys.executable, str(JOB)],
        env=dict(env),
        capture_output=True,
        text=True,
        timeout=timeout,
        check=False,
    )
    return r.returncode, r.stdout + r.stderr
