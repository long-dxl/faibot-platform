# SPDX-License-Identifier: Apache-2.0
"""Cho torchcodec mượn FFmpeg đi kèm PyAV khi máy không có FFmpeg 4-8 dạng thư viện dùng chung.

torchcodec 0.11 nạp `@rpath/libavutil.<N>.dylib`; wheel PyAV mang FFmpeg 7 với tên có đủ số phiên bản
(`libavutil.59.39.100.dylib`). Lệnh này tạo thư mục symlink tên ngắn và in dòng `export` cho shell.
Không sửa venv, không tải gì. Chỉ cần trên macOS khi Homebrew cài FFmpeg mới hơn bản torchcodec hỗ trợ.
"""

from __future__ import annotations

import re
import subprocess
import sys
import tempfile
from pathlib import Path

import av


def torchcodec_loads() -> bool:
    """torchcodec có nạp được trong một tiến trình con sạch không."""
    probe = subprocess.run(
        [sys.executable, "-c", "import torchcodec.decoders"], capture_output=True, check=False
    )
    return probe.returncode == 0


def make_shim(target: Path) -> Path:
    """Tạo `target/libavutil.59.dylib` → thư viện của PyAV, tương tự cho các thư viện FFmpeg khác."""
    dylibs = Path(av.__file__).parent / ".dylibs"
    target.mkdir(parents=True, exist_ok=True)
    for lib in dylibs.glob("lib*.dylib"):
        m = re.match(r"^(lib(?:av|sw)[a-z]+\.\d+)\.[\d.]+\.dylib$", lib.name)
        if m is None:
            continue
        link = target / f"{m.group(1)}.dylib"
        if link.is_symlink() or link.exists():
            link.unlink()
        link.symlink_to(lib)
    return target


def main() -> None:
    """In `export DYLD_FALLBACK_LIBRARY_PATH=...` nếu cần, hoặc không in gì."""
    if sys.platform != "darwin" or torchcodec_loads():
        return
    shim = make_shim(Path(tempfile.gettempdir()) / "faibotic-compat-ffshim")
    print(f"export DYLD_FALLBACK_LIBRARY_PATH='{shim}'")


if __name__ == "__main__":
    main()
