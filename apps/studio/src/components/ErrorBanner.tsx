// SPDX-License-Identifier: Apache-2.0
// Thông báo lỗi tra theo mã (C7): tiêu đề, gợi ý cách xử lý, và mã để tra cứu.
import type { ErrorCode } from '@faibotic/contracts';
import type { ReactNode, Ref } from 'react';
import { errorText, type ErrorText } from '../i18n/errors.vi.ts';

export interface ErrorBannerProps {
  readonly code: ErrorCode;
  /** Chi tiết ngắn (ví dụ tên khớp) hiện cạnh mã. */
  readonly detail?: string | undefined;
  readonly onRetry?: (() => void) | undefined;
  readonly retryLabel?: string | undefined;
  /** Ref tới nút `onRetry` (trả focus về nút sau khi đóng hộp thoại nút mở ra). */
  readonly retryRef?: Ref<HTMLButtonElement> | undefined;
  readonly onDismiss?: (() => void) | undefined;
  /** Câu thay cho câu tra theo mã (ví dụ câu riêng theo `detail`). */
  readonly text?: ErrorText | undefined;
  /** Nội dung thêm dưới gợi ý (danh sách tay, đếm ngược). */
  readonly children?: ReactNode;
  readonly testId?: string | undefined;
}

export function ErrorBanner({
  code,
  detail,
  onRetry,
  retryLabel,
  retryRef,
  onDismiss,
  text,
  children,
  testId,
}: ErrorBannerProps) {
  const t = text ?? errorText(code);
  return (
    <div
      className={`banner banner-${t.severity}`}
      data-testid={testId}
      role={t.severity === 'error' ? 'alert' : 'status'}
      data-code={code}
    >
      <svg className="banner-icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
        <path d="M12 3 2 21h20L12 3Z" />
        <path d="M12 10v5M12 18h.01" />
      </svg>
      <div className="banner-body">
        <p className="banner-title">{t.title}</p>
        <p className="banner-hint">{t.hint}</p>
        {children}
        <p className="banner-code">
          Mã lỗi: <code>{code}</code>
          {detail ? <> · {detail}</> : null}
        </p>
      </div>
      <div className="banner-actions">
        {onRetry ? (
          <button ref={retryRef} type="button" className="btn btn-secondary" onClick={onRetry}>
            {retryLabel ?? 'Thử lại'}
          </button>
        ) : null}
        {onDismiss ? (
          <button type="button" className="btn btn-ghost" onClick={onDismiss}>
            Đóng
          </button>
        ) : null}
      </div>
    </div>
  );
}
