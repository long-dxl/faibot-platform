#!/bin/sh
# SPDX-License-Identifier: Apache-2.0
# Từ chối khi file nội bộ bị git theo dõi, hoặc file được theo dõi còn dấu vết nội bộ:
# tên vai trò nội bộ, chữ chỉ trợ lý AI hoặc tác tử tự động, nhãn ước lượng nội bộ,
# IP và tên máy ảo nội bộ.
# Ngoại lệ (chuỗi cố định, mỗi dòng một chuỗi): tooling/internal-files-allow.txt
# Dùng: sh tooling/check-internal-files.sh [thư mục repo]
set -eu

repo=${1:-$(git rev-parse --show-toplevel)}
cd "$repo"
fail=0

# 1. Tên file nội bộ (ở bất kỳ thư mục nào)
internal=$(git ls-files --cached | grep -E '(^|/)(PLAN-[^/]*\.md|ROADMAP\.md|QC\.md|LOG-[^/]*\.md|ARCHITECTURE\.md)$|(^|/)\.[c]laude/' || true)
if [ -n "$internal" ]; then
  echo "check-internal-files: file nội bộ đang bị git theo dõi:" >&2
  echo "$internal" | sed 's/^/  /' >&2
  fail=1
fi

# 2. Dấu vết nội bộ trong nội dung. Mẫu viết sao cho chính file này không khớp.
# Ngoại lệ lọc theo cụm từ: xoá cụm được phép khỏi dòng rồi dò lại, nên dòng còn dấu vết khác vẫn bị bắt.
allow_file=tooling/internal-files-allow.txt
strip_allowed() {
  if [ -f "$allow_file" ]; then
    script=$(sed -e '/^$/d' -e 's/[][\\/.*^$]/\\&/g' -e 's/.*/s\/&\/\/g/' "$allow_file")
    sed -e "$script"
  else
    cat
  fi
}
# Bộ lọc thêm cho từng luật (biểu thức sed -E), áp sau danh sách ngoại lệ; rỗng thì bỏ qua.
extra_strip=''
strip_extra() {
  if [ -n "$extra_strip" ]; then
    # Chạy hai lượt: lượt đầu ăn mất ký tự ngăn cách nên bỏ sót mã đứng sát mã trước.
    sed -E -e "$extra_strip" -e "$extra_strip"
  else
    cat
  fi
}
scan() {
  label=$1
  shift
  set +e
  hits=$(git grep --cached -nI "$@" -- . ':(exclude)pnpm-lock.yaml' 2>&1)
  rc=$?
  set -e
  if [ "$rc" -gt 1 ]; then
    echo "check-internal-files: git grep lỗi (mã $rc): $hits" >&2
    exit 2
  fi
  [ "$rc" -eq 0 ] || return 0
  # Bỏ tiền tố "đường dẫn:dòng:" trước khi dò lại, rồi giữ dòng gốc để báo.
  kept=$(printf '%s\n' "$hits" | while IFS= read -r line; do
    content=${line#*:}
    content=${content#*:}
    if printf '%s\n' "$content" | strip_allowed | strip_extra | grep -q "$@"; then
      printf '%s\n' "$line"
    fi
  done)
  if [ -n "$kept" ]; then
    echo "check-internal-files: $label:" >&2
    printf '%s\n' "$kept" | sed 's/^/  /' >&2
    fail=1
  fi
}

scan "tên vai trò nội bộ" -E -e '(^|[^A-Za-z0-9_])(sp|ks|cl|vh)-[a-z]{2,}'
scan "chữ chỉ trợ lý AI" -i -e '[c]laude'
scan "chữ chỉ tác tử tự động" -iwE -e '[a]gents?'
scan "nhãn ước lượng nội bộ" -E -e '\[S''L[]:]'
# Hạ tầng nội bộ: IP công khai dải 20.x của máy ảo dev và tên ngắn của máy ảo (đứng riêng, mọi kiểu chữ).
# Mô tả máy trong tài liệu dùng dạng trung tính, ví dụ "máy ảo Linux 4 nhân không GPU".
scan "IP máy ảo nội bộ" -E -e '(^|[^0-9.])2[0]\.[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}([^0-9.]|$)'
# Mã locale BCP 47 / POSIX (ko-KR, EN-HK, ja_JP, zh-Hant-HK) là hợp lệ: chỉ bỏ phần mã vùng (viết hoa),
# giữ mã ngôn ngữ, nên tên máy đứng trước mã vùng (dạng tên máy, gạch nối, mã vùng) vẫn bị bắt khi dò lại.
# Giới hạn: tiền tố 2-3 chữ cái khác tên máy rồi tới mã vùng viết hoa (ví dụ vm và mã vùng Hồng Kông) bị coi là locale.
# Gạch dưới là ký tự chữ với -w, nên dạng tên máy_mã vùng không bị luật này bắt.
# Mẫu viết [H]K để chính dòng này không khớp luật.
extra_strip='s/(^|[^A-Za-z0-9_])([A-Za-z]{2,3}([-_][A-Za-z][a-z]{3})?)[-_]([H]K|[J]P|[K]R)([^A-Za-z0-9_]|$)/\1\2\5/g'
scan "tên máy ảo nội bộ" -iwE -e '([h]k|[j]p|[k]r)'
extra_strip=''

if [ "$fail" -ne 0 ]; then
  exit 1
fi
echo "check-internal-files ok ($(git ls-files --cached | wc -l | tr -d ' ') file được theo dõi)"
