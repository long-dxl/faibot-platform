// SPDX-License-Identifier: Apache-2.0
import type { ReactNode, Ref } from 'react';
import type { Screen } from '../app/routes.ts';

/** Tiêu đề màn: h1 nhận focus khi đổi màn (trình đọc màn hình đọc tên màn mới). */
export function PageHead({
  screen,
  headingRef,
  children,
}: {
  readonly screen: Screen;
  readonly headingRef?: Ref<HTMLHeadingElement> | undefined;
  readonly children?: ReactNode;
}) {
  return (
    <header className="page-head">
      <div>
        <h1 ref={headingRef} tabIndex={-1}>
          {screen.title}
        </h1>
        <p className="lead">{screen.summary}</p>
      </div>
      {children ? <div className="page-actions">{children}</div> : null}
    </header>
  );
}
