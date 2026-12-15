// SPDX-License-Identifier: Apache-2.0
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  E2eCrashProbe,
  SafetyAlertsCrashed,
  ScreenBoundary,
  ScreenCrashed,
} from './ScreenBoundary.tsx';

describe('ScreenBoundary', () => {
  it('lỗi render: getDerivedStateFromError chuyển sang fallback', () => {
    expect(ScreenBoundary.getDerivedStateFromError()).toEqual({ failed: true });
  });

  it('không lỗi: hiện nội dung', () => {
    const html = renderToStaticMarkup(
      <ScreenBoundary fallback={() => <p>lỗi</p>}>
        <p>màn</p>
      </ScreenBoundary>,
    );
    expect(html).toBe('<p>màn</p>');
  });

  it('màn lỗi: giữ tiêu đề, role=alert, câu tiếng Việt, nút Tải lại màn', () => {
    const html = renderToStaticMarkup(<ScreenCrashed title="Teleop" onReload={() => undefined} />);
    expect(html).toContain('<h1 tabindex="-1">Teleop</h1>');
    expect(html).toContain('role="alert"');
    expect(html).toContain('Màn Teleop gặp lỗi khi hiển thị');
    expect(html).toContain('Shift+Esc vẫn dùng được');
    expect(html).toContain('Tải lại màn');
  });

  it('băng báo an toàn lỗi: vẫn hướng dẫn ngắt nguồn', () => {
    const html = renderToStaticMarkup(<SafetyAlertsCrashed onReload={() => undefined} />);
    expect(html).toContain('role="alert"');
    expect(html).toContain('ngắt nguồn servo');
  });

  it('bản thường (không phải runtime giả): đầu dò e2e không ném dù có khoá', () => {
    expect(import.meta.env.VITE_STUDIO_RUNTIME).not.toBe('fake');
    expect(renderToStaticMarkup(<E2eCrashProbe />)).toBe('');
  });
});
