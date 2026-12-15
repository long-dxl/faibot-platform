# SPDX-License-Identifier: Apache-2.0
"""Dòng lệnh: sinh khoá, từ chối cấu hình không an toàn, cổng mặc định khớp CSP của Studio."""

from __future__ import annotations

import json
import os
import subprocess
import sys
from pathlib import Path

import pytest
from websockets.sync.client import connect

from policy_bridge import DEFAULT_PORT
from policy_bridge import protocol as p
from policy_bridge.__main__ import main

ROOT = Path(__file__).resolve().parents[3]
SRC = Path(__file__).resolve().parents[1] / "src"


def test_cong_mac_dinh_khop_bridge_defaults() -> None:
    defaults = json.loads((ROOT / "tooling" / "bridge-defaults.json").read_text(encoding="utf-8"))
    assert defaults["localPort"] == DEFAULT_PORT


def test_gen_key_khong_ghi_de(tmp_path: Path) -> None:
    f = tmp_path / "k"
    assert main(["gen-key", str(f)]) == 0
    assert (f.stat().st_mode & 0o777) == 0o600
    assert main(["gen-key", str(f)]) == 1


@pytest.mark.parametrize(
    "extra",
    [
        ["--host", "0.0.0.0"],  # noqa: S104
        ["--host", "192.168.1.10"],
        ["--tls-cert", "/khong/co"],
    ],
)
def test_tu_choi_ws_khong_ma_hoa_ngoai_loopback(tmp_path: Path, extra: list[str]) -> None:
    f = tmp_path / "k"
    main(["gen-key", str(f)])
    assert main(["serve", "--key-file", str(f), *extra]) == 2


def test_tu_choi_file_khoa_mo_quyen(tmp_path: Path) -> None:
    f = tmp_path / "k"
    main(["gen-key", str(f)])
    os.chmod(f, 0o644)
    assert main(["serve", "--key-file", str(f)]) == 2


def test_chay_that_bang_dong_lenh(tmp_path: Path) -> None:
    f = tmp_path / "k"
    main(["gen-key", str(f)])
    key = f.read_text().strip()
    env = {**os.environ, "PYTHONPATH": str(SRC)}
    args = ["serve", "--key-file", str(f), "--port", "0", "--print-port", "--fake-camera", "front=8x6"]
    proc = subprocess.Popen(
        [sys.executable, "-m", "policy_bridge", *args],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        env=env,
    )
    try:
        assert proc.stdout is not None
        line = proc.stdout.readline()
        assert line.startswith("PORT "), line
        port = int(line.split()[1])
        with connect(f"ws://127.0.0.1:{port}/ws") as ws:
            ws.send(p.hello_key(key))
            w = p.decode_text(ws.recv(timeout=5))
            assert w.body["spec"]["cameras"] == [{"name": "front", "width": 8, "height": 6}]
    finally:
        proc.terminate()
        _, err = proc.communicate(timeout=10)
    assert key not in err
    assert "xác thực bằng khoá" in err
