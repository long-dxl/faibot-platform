# SPDX-License-Identifier: Apache-2.0
"""Giải mã ảnh trong `obs` về RGB8 HWC. Kiểm cỡ khai trong phần đầu file trước khi giải mã (chặn bom giải nén)."""

from __future__ import annotations

import io

import numpy as np
import numpy.typing as npt
from PIL import Image

from .protocol import ImagePart

#: Trần số điểm ảnh của một ảnh (1920x1080); policy dùng ảnh nhỏ hơn nhiều.
MAX_PIXELS = 1920 * 1080

U8 = npt.NDArray[np.uint8]


class ImageError(ValueError):
    pass


def decode_image(part: ImagePart) -> U8:
    if part.width * part.height > MAX_PIXELS or part.width == 0 or part.height == 0:
        raise ImageError("cỡ ảnh vượt trần")
    if part.encoding == "raw":
        if len(part.data) != part.width * part.height * 3:
            raise ImageError("ảnh raw sai cỡ")
        return np.frombuffer(part.data, dtype=np.uint8).reshape(part.height, part.width, 3).copy()
    fmt = "JPEG" if part.encoding == "jpeg" else "PNG"
    try:
        with Image.open(io.BytesIO(part.data), formats=[fmt]) as im:
            if im.size != (part.width, part.height):
                raise ImageError("cỡ ảnh trong file khác phần đầu")
            rgb = im.convert("RGB")
            arr = np.asarray(rgb, dtype=np.uint8)
    except ImageError:
        raise
    except (OSError, ValueError, Image.DecompressionBombError) as e:
        raise ImageError("ảnh không giải mã được") from e
    return arr.copy()


def encode_jpeg(rgb: U8, quality: int = 90) -> bytes:
    """Mã hoá JPEG như client thử (4:2:0, như canvas của trình duyệt)."""
    buf = io.BytesIO()
    Image.fromarray(rgb, "RGB").save(buf, format="JPEG", quality=quality, subsampling="4:2:0")
    return buf.getvalue()
