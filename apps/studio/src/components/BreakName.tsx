// SPDX-License-Identifier: Apache-2.0
// Tên khớp, servo dạng `left_wrist_flex`: cho xuống dòng ngay sau dấu `_` (thẻ <wbr>), không cắt giữa chữ.
import { Fragment } from 'react';

export function BreakName({ name }: { readonly name: string }) {
  const parts = name.split('_');
  return (
    <>
      {parts.map((p, i) => (
        <Fragment key={i}>
          {p}
          {i < parts.length - 1 ? (
            <>
              _<wbr />
            </>
          ) : null}
        </Fragment>
      ))}
    </>
  );
}
