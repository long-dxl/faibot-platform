// SPDX-License-Identifier: Apache-2.0
// Màn bị khoá với loại robot đang nối (đợt 1: Ghi dữ liệu và Chạy policy với Faibot M1, PLAN 3.15 mục G): nói rõ lý
// do và việc làm được thay, không ẩn im lặng.
import { Link } from '../app/router.tsx';

export function FeatureLocked({
  title,
  reason,
  testId,
}: {
  readonly title: string;
  readonly reason: string;
  readonly testId: string;
}) {
  return (
    <section
      className="empty feature-locked"
      aria-labelledby={`${testId}-title`}
      data-testid={testId}
    >
      <svg className="empty-icon" viewBox="0 0 48 48" aria-hidden="true" focusable="false">
        <rect x="12" y="21" width="24" height="19" rx="3" />
        <path d="M17 21v-5a7 7 0 0 1 14 0v5M24 29v4" />
      </svg>
      <h2 id={`${testId}-title`}>{title}</h2>
      <p>{reason}</p>
      <p>
        <Link className="btn btn-primary" to="/teleop">
          Sang Teleop
        </Link>
      </p>
    </section>
  );
}
