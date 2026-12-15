# SPDX-License-Identifier: Apache-2.0
"""Mã hoá và giải mã thông điệp giao thức bridge v1 (C13, `packages/contracts/src/infra/bridge-protocol.md`).

Thuần dữ liệu, không I/O. Mã hoá theo dạng chuẩn để ra cùng byte với phía TypeScript (T6.0).
"""

from __future__ import annotations

import json
import math
import struct
from dataclasses import dataclass, field
from typing import Any, Final, Literal

import numpy as np
import numpy.typing as npt

PROTOCOL_VERSION: Final = 1
WS_PATH: Final = "/ws"
HEALTH_PATH: Final = "/healthz"
AUTH_TIMEOUT_S: Final = 3.0
HELLO_MAX_BYTES: Final = 4096
MAX_MESSAGE_BYTES: Final = 8 * 1024 * 1024
MAX_HEADER_BYTES: Final = 65536
TOKEN_TTL_S: Final = 28800
MIN_KEY_LENGTH: Final = 24
BINARY_MAGIC: Final = b"FBR1"

CLOSE: Final = {
    "protocol_error": 4400,
    "unauthorized": 4401,
    "auth_timeout": 4408,
    "replaced": 4409,
    "session_expired": 4410,
    "version_mismatch": 4426,
    "overloaded": 4429,
    "server_error": 4500,
}

IMAGE_ENCODINGS: Final = ("jpeg", "png", "raw")
ERROR_CODES: Final = ("policy.shape_mismatch", "policy.inference_failed", "policy.busy")

ImageEncoding = Literal["jpeg", "png", "raw"]
F32 = npt.NDArray[np.float32]


class ProtocolError(ValueError):
    """Thông điệp sai dạng. `close` là tên mã đóng trong `CLOSE`."""

    def __init__(self, message: str, close: str = "protocol_error") -> None:
        super().__init__(message)
        self.close = close


# ---------------------------------------------------------------- kiểu dữ liệu


@dataclass(frozen=True)
class CameraSpec:
    name: str
    width: int
    height: int


@dataclass(frozen=True)
class PolicySpec:
    """`PolicySpec` của C11, cùng thứ tự trường."""

    policy_type: str
    state_names: tuple[str, ...]
    action_names: tuple[str, ...]
    cameras: tuple[CameraSpec, ...]
    chunk_size: int
    n_action_steps: int
    fps: float
    needs_task: bool

    def to_json(self) -> dict[str, Any]:
        return {
            "policyType": self.policy_type,
            "stateNames": list(self.state_names),
            "actionNames": list(self.action_names),
            "cameras": [{"name": c.name, "width": c.width, "height": c.height} for c in self.cameras],
            "chunkSize": self.chunk_size,
            "nActionSteps": self.n_action_steps,
            "fps": self.fps,
            "needsTask": self.needs_task,
        }

    @staticmethod
    def from_json(d: Any) -> PolicySpec:
        if not isinstance(d, dict):
            raise ProtocolError("spec không phải object")
        cams = d.get("cameras")
        if not isinstance(cams, list):
            raise ProtocolError("spec.cameras sai dạng")
        return PolicySpec(
            policy_type=_str(d, "policyType"),
            state_names=tuple(_str_list(d, "stateNames")),
            action_names=tuple(_str_list(d, "actionNames")),
            cameras=tuple(CameraSpec(_str(c, "name"), _uint(c, "width"), _uint(c, "height")) for c in cams),
            chunk_size=_uint(d, "chunkSize"),
            n_action_steps=_uint(d, "nActionSteps"),
            fps=_num(d, "fps"),
            needs_task=_bool(d, "needsTask"),
        )


@dataclass(frozen=True)
class ImagePart:
    name: str
    encoding: ImageEncoding
    width: int
    height: int
    data: bytes


@dataclass(frozen=True)
class ObsMessage:
    seq: int
    tick: int
    t_ms: float
    state: F32
    images: tuple[ImagePart, ...]
    task: str | None = None


@dataclass(frozen=True)
class ActionsMessage:
    seq: int
    tick: int
    actions: F32  # (steps, action_dim)
    inference_ms: float


@dataclass(frozen=True)
class TextMessage:
    """Thông điệp văn bản đã giải mã; `body` giữ đúng thứ tự khoá."""

    type: str
    body: dict[str, Any] = field(default_factory=dict)


# ---------------------------------------------------------------- JSON chuẩn


def _canon(x: Any) -> Any:
    """Đưa giá trị về dạng mà `json.dumps` in ra giống `JSON.stringify`."""
    if isinstance(x, bool) or x is None or isinstance(x, str):
        return x
    if isinstance(x, int):
        return x
    if isinstance(x, float):
        if not math.isfinite(x):
            raise ProtocolError("số không hữu hạn")
        if x.is_integer() and abs(x) < 2**53:
            return int(x)
        return x
    if isinstance(x, dict):
        return {k: _canon(v) for k, v in x.items()}
    if isinstance(x, list | tuple):
        return [_canon(v) for v in x]
    raise ProtocolError(f"kiểu không mã hoá được: {type(x).__name__}")


def dumps(obj: dict[str, Any]) -> str:
    """JSON chuẩn: không khoảng trắng, giữ thứ tự khoá, giữ ký tự ngoài ASCII."""
    s = json.dumps(_canon(obj), separators=(",", ":"), ensure_ascii=False, allow_nan=False)
    s.encode("utf-8")  # ném khi có surrogate lẻ, như phía TS từ chối
    return s


def round3(x: float) -> float:
    """Làm tròn 3 chữ số như `Math.round(x * 1000) / 1000` của JavaScript (nửa lên về +vô cực)."""
    y = float(x) * 1000.0
    if not math.isfinite(y):
        raise ProtocolError("số không hữu hạn")
    r = math.floor(y)
    if y - r >= 0.5:
        r += 1
    return r / 1000.0


# ---------------------------------------------------------------- văn bản


def encode_text(msg_type: str, **fields: Any) -> str:
    return dumps({"type": msg_type, "v": PROTOCOL_VERSION, **fields})


def hello_key(key: str) -> str:
    return encode_text("hello", key=key)


def hello_token(token: str) -> str:
    return encode_text("hello", token=token)


def welcome(token: str, expires_at_ms: int, spec: PolicySpec, max_message_bytes: int) -> str:
    return encode_text(
        "welcome",
        token=token,
        expiresAtMs=expires_at_ms,
        spec=spec.to_json(),
        maxMessageBytes=max_message_bytes,
    )


def error(seq: int, code: str, message: str) -> str:
    if code not in ERROR_CODES:
        raise ValueError(code)
    return encode_text("error", seq=seq, code=code, message=message)


def decode_text(data: str | bytes) -> TextMessage:
    """Giải mã khung văn bản; kiểm `type`, `v` và các trường của từng loại."""
    try:
        obj = json.loads(data)
    except (ValueError, UnicodeDecodeError, RecursionError) as e:
        raise ProtocolError("JSON sai dạng") from e
    if not isinstance(obj, dict):
        raise ProtocolError("thông điệp không phải object")
    _check_version(obj)
    t = obj.get("type")
    if t == "hello":
        has_key, has_token = "key" in obj, "token" in obj
        if has_key == has_token:
            raise ProtocolError("hello cần đúng một trong key hoặc token", "unauthorized")
        _str(obj, "key" if has_key else "token")
    elif t in ("reset", "reset_ok", "ping", "pong"):
        _uint(obj, "seq")
    elif t == "welcome":
        _str(obj, "token")
        _uint(obj, "expiresAtMs")
        PolicySpec.from_json(obj.get("spec"))
        _uint(obj, "maxMessageBytes")
    elif t == "error":
        _uint(obj, "seq")
        if obj.get("code") not in ERROR_CODES:
            raise ProtocolError("mã lỗi lạ")
        _str(obj, "message")
    else:
        raise ProtocolError("loại thông điệp lạ")
    return TextMessage(type=t, body=obj)


# ---------------------------------------------------------------- nhị phân


def _envelope(header: dict[str, Any], payload: bytes) -> bytes:
    h = dumps(header).encode("utf-8")
    pad = (-(8 + len(h))) % 4
    h += b" " * pad
    if len(h) > MAX_HEADER_BYTES:
        raise ProtocolError("phần đầu quá lớn")
    return BINARY_MAGIC + struct.pack("<I", len(h)) + h + payload


def _split(data: bytes) -> tuple[dict[str, Any], memoryview]:
    if len(data) < 8 or data[:4] != BINARY_MAGIC:
        raise ProtocolError("khung nhị phân sai dấu hiệu")
    (h_len,) = struct.unpack_from("<I", data, 4)
    if h_len == 0 or h_len > MAX_HEADER_BYTES or 8 + h_len > len(data):
        raise ProtocolError("độ dài phần đầu sai")
    if (8 + h_len) % 4 != 0:
        raise ProtocolError("phần đầu chưa đệm đủ")
    try:
        header = json.loads(bytes(data[8 : 8 + h_len]).decode("utf-8"))
    except (ValueError, UnicodeDecodeError, RecursionError) as e:
        raise ProtocolError("phần đầu JSON sai dạng") from e
    if not isinstance(header, dict):
        raise ProtocolError("phần đầu không phải object")
    _check_version(header)
    return header, memoryview(data)[8 + h_len :]


def encode_obs(msg: ObsMessage) -> bytes:
    state = np.ascontiguousarray(msg.state, dtype="<f4").reshape(-1)
    header: dict[str, Any] = {
        "type": "obs",
        "v": PROTOCOL_VERSION,
        "seq": msg.seq,
        "tick": msg.tick,
        "tMs": round3(msg.t_ms),
        "state": int(state.size),
        "images": [
            {"name": im.name, "encoding": im.encoding, "width": im.width, "height": im.height, "bytes": len(im.data)}
            for im in msg.images
        ],
    }
    if msg.task is not None:
        header["task"] = msg.task
    return _envelope(header, state.tobytes() + b"".join(im.data for im in msg.images))


def encode_actions(msg: ActionsMessage) -> bytes:
    a = np.ascontiguousarray(msg.actions, dtype="<f4")
    if a.ndim != 2:
        raise ValueError("actions phải là (steps, action_dim)")
    header = {
        "type": "actions",
        "v": PROTOCOL_VERSION,
        "seq": msg.seq,
        "tick": msg.tick,
        "steps": int(a.shape[0]),
        "actionDim": int(a.shape[1]),
        "inferenceMs": round3(msg.inference_ms),
    }
    return _envelope(header, a.tobytes())


def decode_binary(data: bytes) -> ObsMessage | ActionsMessage:
    header, payload = _split(data)
    t = header.get("type")
    if t == "obs":
        return _decode_obs(header, payload)
    if t == "actions":
        return _decode_actions(header, payload)
    raise ProtocolError("loại khung nhị phân lạ")


def _decode_obs(h: dict[str, Any], payload: memoryview) -> ObsMessage:
    n_state = _uint(h, "state")
    imgs = h.get("images")
    if not isinstance(imgs, list):
        raise ProtocolError("images sai dạng")
    task = h.get("task")
    if task is not None and not isinstance(task, str):
        raise ProtocolError("task sai dạng")
    off = 4 * n_state
    parts: list[ImagePart] = []
    for im in imgs:
        enc = im.get("encoding") if isinstance(im, dict) else None
        if enc not in IMAGE_ENCODINGS:
            raise ProtocolError("encoding ảnh lạ")
        n = _uint(im, "bytes")
        w, ht = _uint(im, "width"), _uint(im, "height")
        if enc == "raw" and n != w * ht * 3:
            raise ProtocolError("ảnh raw sai cỡ")
        parts.append(ImagePart(_str(im, "name"), enc, w, ht, bytes(payload[off : off + n])))
        off += n
    if off != len(payload):
        raise ProtocolError("độ dài payload không khớp phần đầu")
    state = np.frombuffer(bytes(payload[: 4 * n_state]), dtype="<f4").astype(np.float32)
    return ObsMessage(
        seq=_uint(h, "seq"),
        tick=_uint(h, "tick"),
        t_ms=_num(h, "tMs"),
        state=state,
        images=tuple(parts),
        task=task,
    )


def _decode_actions(h: dict[str, Any], payload: memoryview) -> ActionsMessage:
    steps, dim = _uint(h, "steps"), _uint(h, "actionDim")
    if len(payload) != 4 * steps * dim:
        raise ProtocolError("độ dài payload không khớp phần đầu")
    a = np.frombuffer(bytes(payload), dtype="<f4").astype(np.float32).reshape(steps, dim)
    if not np.isfinite(a).all():
        raise ProtocolError("actions có NaN hoặc vô cực")
    return ActionsMessage(seq=_uint(h, "seq"), tick=_uint(h, "tick"), actions=a, inference_ms=_num(h, "inferenceMs"))


# ---------------------------------------------------------------- kiểm trường


def _check_version(obj: dict[str, Any]) -> None:
    v = obj.get("v")
    if v != PROTOCOL_VERSION or isinstance(v, bool):
        raise ProtocolError("sai phiên bản giao thức", "version_mismatch")


def _str(d: Any, k: str) -> str:
    v = d.get(k) if isinstance(d, dict) else None
    if not isinstance(v, str):
        raise ProtocolError(f"{k} phải là chuỗi")
    return v


def _str_list(d: Any, k: str) -> list[str]:
    v = d.get(k) if isinstance(d, dict) else None
    if not isinstance(v, list) or not all(isinstance(x, str) for x in v):
        raise ProtocolError(f"{k} phải là mảng chuỗi")
    return list(v)


def _uint(d: Any, k: str) -> int:
    v = d.get(k) if isinstance(d, dict) else None
    if isinstance(v, bool) or not isinstance(v, int) or v < 0 or v > 2**53 - 1:
        raise ProtocolError(f"{k} phải là số nguyên không âm")
    return v


def _num(d: Any, k: str) -> float:
    v = d.get(k) if isinstance(d, dict) else None
    if isinstance(v, bool) or not isinstance(v, int | float) or not math.isfinite(v):
        raise ProtocolError(f"{k} phải là số")
    return float(v)


def _bool(d: Any, k: str) -> bool:
    v = d.get(k) if isinstance(d, dict) else None
    if not isinstance(v, bool):
        raise ProtocolError(f"{k} phải là true/false")
    return v
