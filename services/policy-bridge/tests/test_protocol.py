# SPDX-License-Identifier: Apache-2.0
"""T6.0: bộ thông điệp mẫu đọc và ghi giống nhau từng byte; thông điệp sai phiên bản bị từ chối.

Phía TypeScript chạy cùng bộ mẫu trong `packages/policy-remote/src/protocol.test.ts`.
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import numpy as np
import pytest
from fixtures_gen import OUT, all_fixtures

from policy_bridge import protocol as p

FILES = sorted(OUT.glob("*.json"))


def load(path: Path) -> dict[str, Any]:
    data: dict[str, Any] = json.loads(path.read_text(encoding="utf-8"))
    return data


def test_t6_0_bo_mau_trong_repo_khop_bo_sinh() -> None:
    gen = {f["name"]: f for f in all_fixtures()}
    on_disk = {load(f)["name"]: load(f) for f in FILES}
    assert on_disk == json.loads(json.dumps(gen, ensure_ascii=False))
    assert len(on_disk) >= 20


def _encode_value(kind: str, v: dict[str, Any]) -> bytes:
    if kind == "text":
        return p.dumps(v).encode("utf-8")
    if v["type"] == "obs":
        imgs = tuple(
            p.ImagePart(i["name"], i["encoding"], i["width"], i["height"], bytes.fromhex(i["dataHex"]))
            for i in v["images"]
        )
        return p.encode_obs(
            p.ObsMessage(v["seq"], v["tick"], v["tMs"], np.array(v["state"], np.float32), imgs, v.get("task"))
        )
    return p.encode_actions(p.ActionsMessage(v["seq"], v["tick"], np.array(v["actions"], np.float32), v["inferenceMs"]))


def _decode_value(kind: str, raw: bytes) -> dict[str, Any]:
    if kind == "text":
        return p.decode_text(raw.decode("utf-8")).body
    m = p.decode_binary(raw)
    if isinstance(m, p.ObsMessage):
        out: dict[str, Any] = {
            "type": "obs",
            "seq": m.seq,
            "tick": m.tick,
            "tMs": m.t_ms,
            "state": m.state.tolist(),
            "images": [
                {"name": i.name, "encoding": i.encoding, "width": i.width, "height": i.height, "dataHex": i.data.hex()}
                for i in m.images
            ],
        }
        if m.task is not None:
            out["task"] = m.task
        return out
    return {
        "type": "actions",
        "seq": m.seq,
        "tick": m.tick,
        "steps": m.actions.shape[0],
        "actionDim": m.actions.shape[1],
        "inferenceMs": m.inference_ms,
        "actions": m.actions.tolist(),
    }


VALID = [f for f in FILES if "reject" not in load(f)]
INVALID = [f for f in FILES if "reject" in load(f)]


@pytest.mark.parametrize("path", VALID, ids=lambda f: f.stem)
def test_t6_0_doc_va_ghi_giong_nhau(path: Path) -> None:
    f = load(path)
    raw = bytes.fromhex(f["hex"])
    assert _decode_value(f["kind"], raw) == f["value"]
    assert _encode_value(f["kind"], f["value"]) == raw


@pytest.mark.parametrize("path", INVALID, ids=lambda f: f.stem)
def test_t6_0_tu_choi(path: Path) -> None:
    f = load(path)
    raw = bytes.fromhex(f["hex"])
    decode = p.decode_text if f["kind"] == "text" else p.decode_binary
    with pytest.raises(p.ProtocolError) as e:
        decode(raw)
    assert e.value.close == f["reject"]


def test_phan_dau_nhi_phan_dem_bon_byte() -> None:
    for n in range(1, 9):
        m = p.ObsMessage(n, 0, 0.0, np.zeros(n, np.float32), (), "x" * n)
        raw = p.encode_obs(m)
        h_len = int.from_bytes(raw[4:8], "little")
        assert (8 + h_len) % 4 == 0
        d = p.decode_binary(raw)
        assert isinstance(d, p.ObsMessage)
        assert d.task == m.task
        assert d.state.tolist() == m.state.tolist()


def test_round3_giong_javascript() -> None:
    # Giá trị tính sẵn bằng Math.round(x * 1000) / 1000 trong Node.
    assert p.round3(0.0005) == 0.001
    assert p.round3(-0.0005) == 0.0
    assert p.round3(1.0005) == 1.001
    assert p.round3(2.675) == 2.675
    assert p.round3(1767225600123.4567) == 1767225600123.457


def test_json_chuan_so_nguyen_va_unicode() -> None:
    assert p.dumps({"a": 30.0, "b": 0.5, "c": "gắp", "d": [1, 2.25]}) == '{"a":30,"b":0.5,"c":"gắp","d":[1,2.25]}'
    with pytest.raises(p.ProtocolError):
        p.dumps({"a": float("nan")})
