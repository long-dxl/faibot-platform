# SPDX-License-Identifier: Apache-2.0
"""Phần thuần của kịch bản job: đọc tham số, đọc loss, che token (T4.4 phía job)."""

from __future__ import annotations

import sys

import pytest
from train_job import (
    Config,
    JobError,
    Redactor,
    check_codebase_version,
    check_lerobot_version,
    parse_metric,
    run_streaming,
)

TOKEN = "hf_secretTOKENaaaaaaaaaaaaaaaaaaaaaa"


def test_parse_metric() -> None:
    line = "INFO 2026-11-21 ot_train.py:420 step:200 smpl:1K ep:3 epch:1.04 loss:0.512 grdn:9.1 lr:1.0e-05"
    assert parse_metric(line) == (200, 0.512)
    assert parse_metric("step:2K smpl:16K loss:8.7e-02") == (2000, 0.087)
    assert parse_metric("không có số liệu") is None


def test_redactor() -> None:
    r = Redactor([TOKEN])
    assert r(f"Authorization: Bearer {TOKEN}") == "Authorization: Bearer hf_***"
    assert r("hf_khacKhacKhac123") == "hf_***"


def test_run_streaming_che_token_tien_trinh_con() -> None:
    lines: list[str] = []
    code = run_streaming(
        [sys.executable, "-c", "import os; print('token=' + os.environ['HF_TOKEN'])"],
        Redactor([TOKEN]),
        lines.append,
        {"HF_TOKEN": TOKEN, "PATH": ""},
    )
    assert code == 0
    assert lines == ["token=hf_***"]


def test_config_thieu_bien_va_sai_dang() -> None:
    base = {
        "FAIBOTIC_POLICY": "act",
        "FAIBOTIC_DATASET": "a/b",
        "FAIBOTIC_OUTPUT_REPO": "a/c",
        "FAIBOTIC_STEPS": "10",
        "FAIBOTIC_BATCH_SIZE": "2",
    }
    assert Config.from_env(base).steps == 10
    for bad in (
        {"FAIBOTIC_STEPS": "0"},
        {"FAIBOTIC_STEPS": "-1"},
        {"FAIBOTIC_POLICY": "diffusion"},
        {"FAIBOTIC_JOB_SPEC": "2"},
        {"FAIBOTIC_DATASET": ""},
        {"FAIBOTIC_SEED": "x"},
    ):
        with pytest.raises(JobError) as e:
            Config.from_env({**base, **bad})
        assert e.value.code == "train.invalid_spec"


def test_kiem_phien_ban() -> None:
    check_lerobot_version("0.6.1")
    check_codebase_version({"codebase_version": "v3.0"})
    with pytest.raises(JobError, match=r"0\.6\.1"):
        check_lerobot_version("0.6.2")
    with pytest.raises(JobError) as e:
        check_codebase_version({"codebase_version": "v2.1"})
    assert e.value.code == "train.dataset_version"
