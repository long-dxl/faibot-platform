# SPDX-License-Identifier: Apache-2.0
"""T4.3: dataset codebase_version khác v3.0 hoặc LeRobot trong job khác 0.6.1 thì job dừng với lỗi rõ."""

from __future__ import annotations

import json
import shutil
from pathlib import Path

from conftest import TOKEN, job_env, run_job


def test_lerobot_khac_0_6_1_thi_dung(tmp_path: Path) -> None:
    fake = tmp_path / "fake-site" / "lerobot"
    fake.mkdir(parents=True)
    (fake / "__init__.py").write_text('__version__ = "0.5.0"\n')
    env = job_env(tmp_path, PYTHONPATH=str(tmp_path / "fake-site"))
    code, log = run_job(env, timeout=120)
    assert code == 3, log
    assert "FAIBOTIC_ERROR train.lerobot_version LeRobot trong job là 0.5.0, cần đúng 0.6.1" in log
    assert "step=train" not in log
    assert TOKEN not in log


def test_dataset_khong_phai_v3_thi_dung(tmp_path: Path, synth_dataset: Path) -> None:
    old = tmp_path / "dataset-v21"
    shutil.copytree(synth_dataset, old)
    info_path = old / "meta" / "info.json"
    info = json.loads(info_path.read_text())
    info["codebase_version"] = "v2.1"
    info_path.write_text(json.dumps(info))
    code, log = run_job(job_env(tmp_path, FAIBOTIC_DATASET_ROOT=str(old)), timeout=300)
    assert code == 3, log
    assert "FAIBOTIC lerobot_version=0.6.1" in log
    assert "FAIBOTIC_ERROR train.dataset_version dataset có codebase_version='v2.1', cần v3.0" in log
    assert "step=train" not in log


def test_thieu_cong_cu_xuat_onnx_thi_dung_ro(tmp_path: Path, synth_dataset: Path) -> None:
    # Repo kịch bản không có tools/export-onnx/export_act.py: dừng sau train, không đẩy gì lên Hub.
    scripts = tmp_path / "scripts"
    scripts.mkdir()
    env = job_env(
        tmp_path,
        FAIBOTIC_DATASET_ROOT=str(synth_dataset),
        FAIBOTIC_STEPS="2",
        FAIBOTIC_EXPORT_ONNX="1",
        FAIBOTIC_SCRIPTS_DIR=str(scripts),
    )
    code, log = run_job(env, timeout=600)
    assert code == 3, log
    assert "FAIBOTIC_ERROR train.export_failed thiếu tools/export-onnx/export_act.py" in log
    assert not (tmp_path / "hub").exists()
