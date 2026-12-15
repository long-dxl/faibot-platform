// SPDX-License-Identifier: Apache-2.0
// Khoá "Ghi episode" khi runtime vừa báo giảm nhịp: chờ đủ THROTTLE_SETTLE_MS rồi mới cho ghi.
import { describe, expect, it } from 'vitest';
import { THROTTLE_SETTLE_MS, throttleWaitMs } from './record.ts';

describe('throttleWaitMs', () => {
  it('chưa từng giảm nhịp: không chờ', () => {
    expect(throttleWaitMs(null, 1000)).toBe(0);
  });
  it('vừa giảm nhịp: chờ phần còn lại, hết hạn thì 0', () => {
    expect(throttleWaitMs(1000, 1000)).toBe(THROTTLE_SETTLE_MS);
    expect(throttleWaitMs(1000, 1000 + THROTTLE_SETTLE_MS - 1)).toBe(1);
    expect(throttleWaitMs(1000, 1000 + THROTTLE_SETTLE_MS)).toBe(0);
    expect(throttleWaitMs(1000, 1000 + THROTTLE_SETTLE_MS * 3)).toBe(0);
  });
});
