// SPDX-License-Identifier: Apache-2.0
// QC2 m1-ui-real: danh sách servo trong banner lỗi (chuỗi nối dấu phẩy của runtime) xuống dòng được và gọn.
import { describe, expect, it } from 'vitest';
import { motorList } from './SafetyAlerts.tsx';

describe('motorList', () => {
  it('tách chuỗi nối dấu phẩy, nối ", "', () => {
    expect(motorList('left_pan,left_shoulder,left_shoulder_b')).toBe(
      'left_pan, left_shoulder, left_shoulder_b',
    );
    expect(motorList(['a', 'b'])).toBe('a, b');
  });

  it('quá 6 servo: rút gọn kèm số', () => {
    const names = Array.from({ length: 17 }, (_, i) => `s${i}`);
    expect(motorList(names.join(','))).toBe('17 servo: s0, s1, s2, s3, s4, s5 và 11 servo khác');
  });
});
