# SPDX-License-Identifier: Apache-2.0
"""Mở một cặp pty, in đường dẫn đầu slave ra stderr ("PTY <đường dẫn>"), chuyển byte hai chiều giữa đầu
master và stdin/stdout. Dùng cho `pnpm vbus:serve`: Node không mở được pty nếu không có thư viện native.
Chỉ dùng thư viện chuẩn; chạy được trên macOS và Linux."""

from __future__ import annotations

import os
import select
import sys
import tty


def main() -> None:
    master, slave = os.openpty()
    tty.setraw(master)
    tty.setraw(slave)
    # giữ đầu slave mở để master không báo EIO khi client đóng rồi mở lại cổng
    name = os.ttyname(slave)
    sys.stderr.write(f"PTY {name}\n")
    sys.stderr.flush()
    stdin = sys.stdin.fileno()
    stdout = sys.stdout.fileno()
    while True:
        ready, _, _ = select.select([master, stdin], [], [])
        if master in ready:
            data = os.read(master, 4096)
            if data:
                os.write(stdout, data)
        if stdin in ready:
            data = os.read(stdin, 4096)
            if not data:
                return
            os.write(master, data)


if __name__ == "__main__":
    main()
