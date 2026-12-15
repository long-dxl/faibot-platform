# SPDX-License-Identifier: Apache-2.0
"""Bộ thông điệp mẫu của giao thức (T6.0). Chạy `python tests/fixtures_gen.py` để ghi lại `protocol-fixtures/`, rồi
`pnpm exec prettier --write services/policy-bridge/protocol-fixtures` (test so nội dung JSON, không so khoảng trắng).

Mỗi file JSON: `name`, `kind` (`text`/`binary`), `hex` (đủ byte của khung), và
- thông điệp hợp lệ: `value`, dạng trung lập ngôn ngữ để hai phía cùng so;
- thông điệp phải bị từ chối: `reject` là tên mã đóng (`version_mismatch`, `protocol_error`, `unauthorized`).
Phía TypeScript (`packages/policy-remote`) và Python cùng đọc thư mục này.
"""

from __future__ import annotations

import json
import struct
import sys
from pathlib import Path
from typing import Any

import numpy as np

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / "src"))

from policy_bridge import protocol as p  # noqa: E402

OUT = HERE.parent / "protocol-fixtures"

SPEC = p.PolicySpec(
    policy_type="act",
    state_names=("shoulder_pan.pos", "gripper.pos"),
    action_names=("shoulder_pan.pos", "gripper.pos"),
    cameras=(p.CameraSpec("front", 4, 2), p.CameraSpec("wrist", 2, 2)),
    chunk_size=3,
    n_action_steps=2,
    fps=30,
    needs_task=False,
)

TOKEN = "v1.1767225600000.AAAAAAAAAAAAAAAAAAAAAA.BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB"  # noqa: S105 (token mẫu, không dùng được)
RAW_FRONT = bytes(range(24))
JPEG_WRIST = bytes.fromhex("ffd8ffe000104a464946ffd9")  # chỉ để kiểm phong bì; bridge không giải mã ở T6.0


def _text(name: str, s: str) -> dict[str, Any]:
    return {"name": name, "kind": "text", "hex": s.encode("utf-8").hex(), "value": json.loads(s)}


def valid() -> list[dict[str, Any]]:
    out = [
        _text("hello-key", p.hello_key("khoá-chia-sẻ-dài-đủ-24-ký-tự")),
        _text("hello-token", p.hello_token(TOKEN)),
        _text("welcome", p.welcome(TOKEN, 1767225600000, SPEC, p.MAX_MESSAGE_BYTES)),
        _text("reset", p.encode_text("reset", seq=7)),
        _text("reset-ok", p.encode_text("reset_ok", seq=7)),
        _text("ping", p.encode_text("ping", seq=8)),
        _text("pong", p.encode_text("pong", seq=8)),
        _text("error-shape", p.error(9, "policy.shape_mismatch", "state sai chiều")),
    ]
    state = np.array([1.5, -12.25], dtype=np.float32)
    obs = p.ObsMessage(
        seq=3,
        tick=120,
        t_ms=1767225600123.4567,
        state=state,
        images=(
            p.ImagePart("front", "raw", 4, 2, RAW_FRONT),
            p.ImagePart("wrist", "jpeg", 2, 2, JPEG_WRIST),
        ),
    )
    out.append(
        {
            "name": "obs-raw-jpeg",
            "kind": "binary",
            "hex": p.encode_obs(obs).hex(),
            "value": {
                "type": "obs",
                "seq": 3,
                "tick": 120,
                "tMs": 1767225600123.457,
                "state": [1.5, -12.25],
                "images": [
                    {"name": "front", "encoding": "raw", "width": 4, "height": 2, "dataHex": RAW_FRONT.hex()},
                    {"name": "wrist", "encoding": "jpeg", "width": 2, "height": 2, "dataHex": JPEG_WRIST.hex()},
                ],
            },
        }
    )
    obs_task = p.ObsMessage(seq=4, tick=0, t_ms=0.5, state=np.zeros(1, np.float32), images=(), task="gắp khối đỏ")
    out.append(
        {
            "name": "obs-task",
            "kind": "binary",
            "hex": p.encode_obs(obs_task).hex(),
            "value": {
                "type": "obs",
                "seq": 4,
                "tick": 0,
                "tMs": 0.5,
                "state": [0],
                "images": [],
                "task": "gắp khối đỏ",
            },
        }
    )
    acts = np.array([[1.0, 2.5], [-0.25, 3.0], [100.0, -45.5]], dtype=np.float32)
    out.append(
        {
            "name": "actions",
            "kind": "binary",
            "hex": p.encode_actions(p.ActionsMessage(seq=3, tick=120, actions=acts, inference_ms=12.3456)).hex(),
            "value": {
                "type": "actions",
                "seq": 3,
                "tick": 120,
                "steps": 3,
                "actionDim": 2,
                "inferenceMs": 12.346,
                "actions": acts.tolist(),
            },
        }
    )
    return out


def _bin(header: dict[str, Any], payload: bytes, pad: bool = True) -> str:
    h = json.dumps(header, separators=(",", ":")).encode()
    if pad:
        h += b" " * ((-(8 + len(h))) % 4)
    return (p.BINARY_MAGIC + struct.pack("<I", len(h)) + h + payload).hex()


def invalid() -> list[dict[str, Any]]:
    act_h = {"type": "actions", "v": 1, "seq": 0, "tick": 0, "steps": 1, "actionDim": 1, "inferenceMs": 0}
    return [
        {
            "name": "bad-hello-v2",
            "kind": "text",
            "hex": b'{"type":"hello","v":2,"key":"x"}'.hex(),
            "reject": "version_mismatch",
        },
        {
            "name": "bad-ping-no-v",
            "kind": "text",
            "hex": b'{"type":"ping","seq":1}'.hex(),
            "reject": "version_mismatch",
        },
        {
            "name": "bad-hello-both",
            "kind": "text",
            "hex": b'{"type":"hello","v":1,"key":"a","token":"b"}'.hex(),
            "reject": "unauthorized",
        },
        {"name": "bad-type", "kind": "text", "hex": b'{"type":"nope","v":1}'.hex(), "reject": "protocol_error"},
        {"name": "bad-json", "kind": "text", "hex": b'{"type":'.hex(), "reject": "protocol_error"},
        {
            "name": "bad-actions-v0",
            "kind": "binary",
            "hex": _bin({**act_h, "v": 0}, b"\0" * 4),
            "reject": "version_mismatch",
        },
        {
            "name": "bad-magic",
            "kind": "binary",
            "hex": "46425232" + _bin(act_h, b"\0" * 4)[8:],
            "reject": "protocol_error",
        },
        {"name": "bad-payload-short", "kind": "binary", "hex": _bin(act_h, b"\0" * 3), "reject": "protocol_error"},
        {"name": "bad-payload-long", "kind": "binary", "hex": _bin(act_h, b"\0" * 8), "reject": "protocol_error"},
        {
            "name": "bad-actions-nan",
            "kind": "binary",
            "hex": _bin(act_h, struct.pack("<f", float("nan"))),
            "reject": "protocol_error",
        },
        {
            "name": "bad-unpadded",
            "kind": "binary",
            "hex": _bin({**act_h, "seq": 10}, b"\0" * 4, pad=False),
            "reject": "protocol_error",
        },
    ]


def all_fixtures() -> list[dict[str, Any]]:
    return valid() + invalid()


def write() -> None:
    OUT.mkdir(exist_ok=True)
    for old in OUT.glob("*.json"):
        old.unlink()
    for f in all_fixtures():
        (OUT / f"{f['name']}.json").write_text(json.dumps(f, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


if __name__ == "__main__":
    write()
