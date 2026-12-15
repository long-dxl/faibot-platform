# SPDX-License-Identifier: Apache-2.0
"""Chặn chạy khi môi trường không phải LeRobot 0.6.1 (ADR 0002)."""

from __future__ import annotations

import os
from pathlib import Path

import lerobot
import pytest

from faibotic_compat import LEROBOT_VERSION


def pytest_configure(config: pytest.Config) -> None:
    """Dừng toàn bộ phiên nếu bản LeRobot lệch; không để test xanh trên bản khác."""
    if lerobot.__version__ != LEROBOT_VERSION:
        pytest.exit(
            f"lerobot {lerobot.__version__} != {LEROBOT_VERSION}: đặt COMPAT_PYTHON tới môi trường "
            f"có lerobot=={LEROBOT_VERSION}",
            returncode=3,
        )


@pytest.fixture(scope="session")
def ts_cases_dir() -> Path:
    """Thư mục chứa file ca thử do phía TS ghi (tools/compat/run.sh đặt COMPAT_CASES_DIR)."""
    raw = os.environ.get("COMPAT_CASES_DIR", "")
    if raw == "":
        pytest.skip("chưa có COMPAT_CASES_DIR: chạy qua tools/compat/run.sh để có ca TS")
    path = Path(raw)
    if not path.is_dir():
        pytest.fail(f"COMPAT_CASES_DIR không phải thư mục: {path}")
    return path
