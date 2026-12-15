// SPDX-License-Identifier: Apache-2.0
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ErrorBanner } from './ErrorBanner.tsx';

describe('ErrorBanner', () => {
  it('lỗi chặn dùng role=alert, có tiêu đề, gợi ý và mã', () => {
    const html = renderToStaticMarkup(<ErrorBanner code="bus.disconnected" />);
    expect(html).toContain('role="alert"');
    expect(html).toContain('Mất kết nối với tay máy');
    expect(html).toContain('<code>bus.disconnected</code>');
    expect(html).not.toContain('Thử lại');
  });

  it('cảnh báo dùng role=status và có nút Thử lại khi được truyền', () => {
    const html = renderToStaticMarkup(
      <ErrorBanner code="dataset.storage_low" onRetry={() => undefined} />,
    );
    expect(html).toContain('role="status"');
    expect(html).toContain('banner-warning');
    expect(html).toContain('Thử lại');
  });

  it('quá nhiệt và hết chỗ lưu hiện đúng câu tiếng Việt', () => {
    expect(renderToStaticMarkup(<ErrorBanner code="bus.overheat" />)).toContain('Servo quá nhiệt');
    expect(renderToStaticMarkup(<ErrorBanner code="dataset.storage_full" />)).toContain(
      'Hết chỗ lưu trên máy',
    );
  });
});
