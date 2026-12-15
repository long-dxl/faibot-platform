#!/bin/sh
# SPDX-License-Identifier: Apache-2.0
# Mọi commit trong khoảng phải có dòng `Signed-off-by:` khớp tên và email tác giả (DCO 1.1).
# Dùng: sh tooling/check-dco.sh [khoảng commit]   (mặc định: mọi commit tới HEAD)
#   CI cho PR: sh tooling/check-dco.sh origin/main..HEAD
set -eu

range=${1:-HEAD}
bad=0
count=0
for sha in $(git rev-list --no-merges "$range"); do
  count=$((count + 1))
  author=$(git show -s --format='%an <%ae>' "$sha")
  if ! git show -s --format='%(trailers:key=Signed-off-by,valueonly)' "$sha" | grep -qxF "$author"; then
    echo "check-dco: commit $(git show -s --format='%h %s' "$sha") thiếu 'Signed-off-by: $author'" >&2
    bad=$((bad + 1))
  fi
done

if [ "$bad" -ne 0 ]; then
  echo "check-dco: $bad/$count commit chưa ký. Sửa: git commit --amend -s (hoặc git rebase --signoff)." >&2
  exit 1
fi
echo "check-dco ok ($count commit)"
