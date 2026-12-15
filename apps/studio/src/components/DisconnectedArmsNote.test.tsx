// SPDX-License-Identifier: Apache-2.0
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { DisconnectedArmsNote } from './SafetyAlerts.tsx';

describe('DisconnectedArmsNote', () => {
  it('tay chưa xác nhận tắt đã ngắt: hướng dẫn rút nguồn hoặc cắm lại rồi Đặt lại', () => {
    const html = renderToStaticMarkup(<DisconnectedArmsNote roles={['follower']} />);
    expect(html).toContain('data-testid="estop-incomplete-disconnected"');
    expect(html).toContain('Tay follower đã ngắt kết nối khi chưa xác nhận tắt lực giữ');
    expect(html).toContain(
      'Rút nguồn điện của tay đó, hoặc cắm lại tay đó rồi bấm Đặt lại để xác nhận tắt.',
    );
    // Câu nằm trong băng role=alert của dừng khẩn chưa trọn; không tự mở vùng alert thứ hai.
    expect(html).not.toContain('role=');
  });

  it('hai tay: nêu cả hai', () => {
    const html = renderToStaticMarkup(<DisconnectedArmsNote roles={['leader', 'follower']} />);
    expect(html).toContain('Tay leader và tay follower đã ngắt kết nối');
    expect(html).toContain('của các tay đó');
  });

  it('không có tay đã ngắt: không hiện gì', () => {
    expect(renderToStaticMarkup(<DisconnectedArmsNote roles={[]} />)).toBe('');
  });
});
