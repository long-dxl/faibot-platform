# SPDX-License-Identifier: Apache-2.0
"""T4.1: ACT 200 bước trên CPU với dataset tổng hợp bản 1, loss giảm; checkpoint đẩy lên Hub giả
load được bằng LeRobot 0.6.1; log không có token (T4.4 phía job)."""

from __future__ import annotations

import json
import time
from pathlib import Path

import pytest
from conftest import TOKEN, job_env, run_job


@pytest.mark.slow
def test_act_200_buoc_loss_giam(tmp_path: Path, synth_dataset: Path) -> None:
    t0 = time.monotonic()
    code, log = run_job(job_env(tmp_path, FAIBOTIC_DATASET_ROOT=str(synth_dataset)))
    elapsed = time.monotonic() - t0
    assert code == 0, log[-4000:]
    assert TOKEN not in log
    assert "FAIBOTIC lerobot_version=0.6.1" in log
    assert "FAIBOTIC codebase_version=v3.0" in log

    repo = tmp_path / "hub" / "alice" / "act-synth"
    meta = json.loads((repo / "faibotic_train.json").read_text())
    losses = meta["losses"]
    assert len(losses) >= 5
    assert losses[-1][0] == 200
    print(f"T4.1: {len(losses)} điểm loss, đầu {meta['loss_first']}, cuối {meta['loss_last']}, {elapsed:.0f} s")
    assert meta["loss_last"] < meta["loss_first"] * 0.5
    assert meta["lerobot_version"] == "0.6.1"

    from lerobot.policies.act.modeling_act import ACTPolicy

    policy = ACTPolicy.from_pretrained(str(repo))
    assert policy.config.type == "act"
    for name in ("config.json", "model.safetensors", "train_config.json"):
        assert (repo / name).is_file(), name
