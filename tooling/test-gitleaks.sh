#!/bin/sh
# SPDX-License-Identifier: Apache-2.0
# T0.3: gitleaks phải bắt được một token dạng Hugging Face sinh lúc chạy.
# Kèm hai ca của allowlist aria-keyshortcuts: tên phím không bị báo, chuỗi ngẫu nhiên vẫn bị bắt.
# Chuỗi giống secret không bao giờ nằm trong repo: tạo trong thư mục tạm rồi xoá.
set -eu

root=$(cd "$(dirname "$0")/.." && pwd)
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

# scan <tên ca> <mã thoát mong đợi>: quét $tmp/case, 1 = có rò rỉ, 0 = sạch.
scan() {
  set +e
  gitleaks dir "$tmp/case" --config "$root/.gitleaks.toml" --no-banner --redact --exit-code 1 >"$tmp/out.txt" 2>&1
  rc=$?
  set -e
  if [ "$rc" -ne "$2" ]; then
    echo "test-gitleaks: ca '$1' cho mã thoát $rc, mong đợi $2" >&2
    cat "$tmp/out.txt" >&2
    exit 1
  fi
  rm -rf "$tmp/case"
}

# hf_ + 34 ký tự chữ ngẫu nhiên
mkdir "$tmp/case"
token="hf_$(LC_ALL=C tr -dc 'A-Za-z' </dev/urandom | head -c 34)"
printf 'HF_TOKEN=%s\n' "$token" >"$tmp/case/leak.env"
scan "token Hugging Face" 1

# Tên thuộc tính ghép lúc chạy: chính file này không chứa mẫu mà gitleaks (kể cả cấu hình cũ) coi là khoá.
attr="aria-key""shortcuts"
mkdir "$tmp/case"
printf '<button %s="Shift+Escape" />\n<a %s="Control+Shift+K Alt+F4" />\n' "$attr" "$attr" >"$tmp/case/ok.tsx"
scan "aria-keyshortcuts tên phím" 0

mkdir "$tmp/case"
# Chuỗi cố định, không ngẫu nhiên: chuỗi ngẫu nhiên có lúc lọt luật generic-api-key (toàn chữ cái, chứa
# stopword như "perl", hoặc entropy < 3,5) nên test chập chờn khoảng 1,3% lần chạy. Chuỗi dưới đây có 24 ký tự
# khác nhau (entropy 4,58), chữ và số xen kẽ nên không có từ nào. Ghép hai nửa để file này không khớp luật.
rand="Zq7Xw2Lp9K""v4Rt6Ny3Bm8Hs5"
printf '<button %s="%s" />\n' "$attr" "$rand" >"$tmp/case/leak.tsx"
scan "aria-keyshortcuts chuỗi ngẫu nhiên" 1

echo "test-gitleaks ok (bắt được token mẫu; allowlist aria-keyshortcuts đúng phạm vi)"
