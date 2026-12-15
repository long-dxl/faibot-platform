// SPDX-License-Identifier: Apache-2.0
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ServoPanel, servoLine } from './SafetyAlerts.tsx';

describe('ServoPanel (WP-210, băng cảnh báo servo)', () => {
  it('mỗi bit lỗi có câu tiếng Việt riêng', () => {
    const lines = (
      ['bus.overheat', 'bus.low_voltage', 'bus.stall', 'bus.servo_status'] as const
    ).map((code) => servoLine({ role: 'follower', t: 0, motor: 'elbow_flex', code, active: true }));
    expect(new Set(lines).size).toBe(4);
    expect(lines[0]).toBe('Tay follower, servo elbow_flex đang báo quá nhiệt');
    expect(lines[1]).toContain('điện áp');
    expect(lines[2]).toContain('quá tải');
    expect(lines[3]).toContain('vượt góc');
  });

  it('bản chụp lúc vào phiên ghi nhiệt độ; role=status, không chiếm focus', () => {
    const html = renderToStaticMarkup(
      <ServoPanel
        kind="entry"
        warnings={[
          {
            role: 'leader',
            t: 0,
            motor: 'gripper',
            code: 'bus.overheat',
            active: true,
            temperatureC: 63.4,
          },
        ]}
      />,
    );
    expect(html).toContain('role="status"');
    expect(html).toContain('data-testid="servo-entry"');
    expect(html).toContain('Tay leader, servo gripper: 63 °C');
    expect(html).not.toContain('<button');
  });

  it('ngăn rỗng thì không vẽ gì', () => {
    expect(renderToStaticMarkup(<ServoPanel kind="loop" warnings={[]} />)).toBe('');
  });
});
