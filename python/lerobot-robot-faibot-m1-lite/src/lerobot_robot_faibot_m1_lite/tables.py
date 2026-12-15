# SPDX-License-Identifier: Apache-2.0
"""Thêm `sts3095` vào bảng Feetech của LeRobot 0.6.1 lúc chạy (vá dữ liệu, không fork).

LeRobot 0.6.1 không có `sts3095`. Số model 2569 và độ phân giải 4096 lấy từ fork lerobot_alohamini `d78dd5c`
(`motors/feetech/tables.py`, Apache-2.0), **CHƯA XÁC MINH trên servo thật** (câu R-7). Bảng thanh ghi, baudrate, mã hoá
dấu dùng chung bảng dòng STS/SMS như `sts3215`.

Phụ thuộc cấu trúc nội bộ của 0.6.1: `FeetechMotorsBus` chép sâu các bảng `MODEL_*` thành thuộc tính lớp lúc import,
riêng `MODEL_PROTOCOL` được đọc trực tiếp; nên vá cả module `tables` lẫn thuộc tính lớp. Trên `main` (0.7) Feetech đã
chuyển sang `rustypot` nên đoạn này phải viết lại khi nâng bản (ADR riêng).
"""

from __future__ import annotations

from typing import Final

from lerobot.motors.feetech import tables
from lerobot.motors.feetech.feetech import FeetechMotorsBus

from .layout import SERVO_MODELS

STS3095: Final = "sts3095"


def _entries() -> dict[str, object]:
    info = SERVO_MODELS[STS3095]
    return {
        "MODEL_CONTROL_TABLE": tables.STS_SMS_SERIES_CONTROL_TABLE,
        "MODEL_RESOLUTION": info.resolution,
        "MODEL_BAUDRATE_TABLE": tables.STS_SMS_SERIES_BAUDRATE_TABLE,
        "MODEL_ENCODING_TABLE": tables.STS_SMS_SERIES_ENCODINGS_TABLE,
        "MODEL_NUMBER_TABLE": info.model_number,
        "MODEL_PROTOCOL": 0,
    }


_CLASS_ATTR: Final = {
    "MODEL_CONTROL_TABLE": "model_ctrl_table",
    "MODEL_RESOLUTION": "model_resolution_table",
    "MODEL_BAUDRATE_TABLE": "model_baudrate_table",
    "MODEL_ENCODING_TABLE": "model_encoding_table",
    "MODEL_NUMBER_TABLE": "model_number_table",
}


def patch_sts3095() -> None:
    """Thêm `sts3095` (idempotent). Nếu LeRobot đã có khoá này với giá trị khác thì ném, không ghi đè."""
    for table_name, value in _entries().items():
        targets: list[dict[str, object]] = [getattr(tables, table_name)]
        attr = _CLASS_ATTR.get(table_name)
        if attr is not None:
            targets.append(getattr(FeetechMotorsBus, attr))
        for table in targets:
            if STS3095 in table and table[STS3095] != value:
                raise RuntimeError(
                    f"Bảng {table_name} của LeRobot đã có '{STS3095}' với giá trị khác ({table[STS3095]!r} != "
                    f"{value!r}); kiểm lại bản LeRobot (plugin viết cho 0.6.1)."
                )
            table[STS3095] = value
    # Hai model cùng số thì bus không phân biệt được servo khi quét.
    numbers = [n for m, n in tables.MODEL_NUMBER_TABLE.items() if m != STS3095]
    if SERVO_MODELS[STS3095].model_number in numbers:
        raise RuntimeError(f"Số model của {STS3095} trùng một model khác trong bảng LeRobot.")
