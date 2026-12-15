# SPDX-License-Identifier: Apache-2.0
"""Bài thử: job dùng token nhận qua secret để ghi một file nhỏ vào repo.

Biến môi trường:
  HF_TOKEN      (secret của job) token của người dùng; không bao giờ in ra.
  PROBE_REPO    repo đích, ví dụ "user/faibotic-probe".
  PROBE_REPO_TYPE  dataset (mặc định) | model.
  HF_ENDPOINT   mặc định https://huggingface.co (test dùng máy chủ giả).
In ra: có token hay không, mã HTTP, thời gian. Chỉ dùng thư viện chuẩn.
"""

from __future__ import annotations

import base64
import json
import os
import sys
import time
import urllib.error
import urllib.request


def main() -> int:
    token = os.environ.get("HF_TOKEN", "")
    repo = os.environ.get("PROBE_REPO", "")
    repo_type = os.environ.get("PROBE_REPO_TYPE", "dataset")
    endpoint = os.environ.get("HF_ENDPOINT", "https://huggingface.co").rstrip("/")
    print(f"has_token={'yes' if token else 'no'} repo={repo or '-'} type={repo_type}", flush=True)
    if not token or not repo:
        print("result=skip (thiếu HF_TOKEN hoặc PROBE_REPO)")
        return 2
    content = f"faibotic probe {time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime())}\n".encode()
    body = "\n".join(
        json.dumps(line)
        for line in (
            {"key": "header", "value": {"summary": "probe: job ghi file bằng token secret"}},
            {
                "key": "file",
                "value": {
                    "path": "probe/job-write.txt",
                    "encoding": "base64",
                    "content": base64.b64encode(content).decode(),
                },
            },
        )
    ).encode()
    req = urllib.request.Request(
        f"{endpoint}/api/{repo_type}s/{repo}/commit/main",
        data=body,
        method="POST",
        headers={"Authorization": f"Bearer {token}", "Content-Type": "application/x-ndjson"},
    )
    started = time.monotonic()
    try:
        with urllib.request.urlopen(req, timeout=60) as resp:
            status = resp.status
    except urllib.error.HTTPError as err:
        status = err.code
    except urllib.error.URLError as err:
        print(f"result=error network {type(err.reason).__name__}")
        return 1
    print(f"result={'ok' if 200 <= status < 300 else 'fail'} http={status} ms={(time.monotonic() - started) * 1000:.0f}")
    return 0 if 200 <= status < 300 else 1


if __name__ == "__main__":
    sys.exit(main())
