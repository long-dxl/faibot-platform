// SPDX-License-Identifier: Apache-2.0
// Trạng thái rỗng của màn cần tay máy: dùng đúng chữ của màn trong routes.ts.
import { Link } from '../app/router.tsx';
import type { Screen } from '../app/routes.ts';

export function NeedArm({ screen }: { readonly screen: Screen }) {
  return (
    <section className="empty" aria-labelledby="empty-title">
      <svg className="empty-icon" viewBox="0 0 48 48" aria-hidden="true" focusable="false">
        <rect x="6" y="10" width="36" height="28" rx="4" />
        <path d="M6 18h36M14 26h12M14 31h8" />
      </svg>
      <h2 id="empty-title">{screen.empty.title}</h2>
      <p>{screen.empty.body}</p>
      {screen.empty.next ? (
        <Link className="btn btn-primary" to={screen.empty.next.path}>
          {screen.empty.next.label}
        </Link>
      ) : null}
    </section>
  );
}
