# SPDX-License-Identifier: Apache-2.0
"""policy-bridge: cầu nối WebSocket giữa Studio và policy LeRobot 0.6.1 (giao thức C13)."""

from __future__ import annotations

from typing import Final

__version__ = "0.1.0"

#: Cổng mặc định; trùng `localPort` trong `tooling/bridge-defaults.json` (CSP của Studio cho phép cổng này).
DEFAULT_PORT: Final = 8765
