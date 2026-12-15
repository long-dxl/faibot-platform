# SPDX-License-Identifier: Apache-2.0
"""Kênh trạng thái robot → teleop trong cùng tiến trình.

`lerobot-record` 0.6.1 ghi vào dataset action **của teleop**, không phải action robot trả về sau khi kẹp
(`record_loop`), và không đưa observation cho teleop. Teleop gộp vì vậy cần biết từ robot: vị trí `hold` của khớp
không được lái (đọc sau `configure`), vị trí hiện tại, đế có mở không và trần tốc độ, lift đã về gốc chưa, để action
ghi xuống là action thật sự áp (đế khoá thì ghi 0, lift chưa về gốc thì ghi độ cao đang giữ). Robot công bố trạng thái
mỗi lần `connect`/`get_observation`; teleop đọc ở `get_action`.
"""

from __future__ import annotations

import threading
from dataclasses import dataclass, field


@dataclass(frozen=True)
class RobotState:
    # Mỗi lần robot kết nối là một phiên mới: teleop khởi tạo lại đích nhích từ `hold`.
    session: int
    # Vị trí giữ yên của 12 khớp tay (`<khớp>.pos`), đọc sau `configure`.
    hold: dict[str, float]
    # Vị trí đọc gần nhất của 12 khớp tay.
    present: dict[str, float]
    base_unlocked: bool
    # Trần (m/s, độ/s) đang áp theo độ cao lift; `None` khi đế khoá.
    base_caps: tuple[float, float] | None
    lift_homed: bool
    lift_height_mm: float
    lift_limits_mm: tuple[float, float] | None = None
    # Chế độ robot (`tram_ban` | `di_dong`): teleop trả đúng bộ khoá action của chế độ (12 hoặc 16).
    mode: str = "di_dong"
    reasons: tuple[str, ...] = field(default_factory=tuple)


_lock = threading.Lock()
_state: RobotState | None = None
_session = 0


def next_session() -> int:
    global _session
    with _lock:
        _session += 1
        return _session


def publish(state: RobotState) -> None:
    global _state
    with _lock:
        _state = state


def clear(session: int) -> None:
    """Robot ngắt kết nối: bỏ trạng thái nếu vẫn là của phiên đó."""
    global _state
    with _lock:
        if _state is not None and _state.session == session:
            _state = None


def current() -> RobotState | None:
    with _lock:
        return _state
