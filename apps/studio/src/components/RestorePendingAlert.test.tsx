// SPDX-License-Identifier: Apache-2.0
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { RestorePendingAlert } from './SafetyAlerts.tsx';

describe('RestorePendingAlert', () => {
  it('calibrate dở sau dừng khẩn: role=alert, câu tiếng Việt yêu cầu bật nguồn và Reset', () => {
    const html = renderToStaticMarkup(<RestorePendingAlert />);
    expect(html).toContain('role="alert"');
    expect(html).toContain('data-testid="restore-pending"');
    expect(html).toContain('Calibrate đang dở: bật nguồn tay robot và bấm Reset trước khi dùng');
  });
});
