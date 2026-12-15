// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { ALL_CASES } from '../src/cases.ts';

describe('ma trận codec', () => {
  it('đủ 2 codec × 3 chế độ phần cứng, id không trùng', () => {
    expect(ALL_CASES.map((c) => c.id)).toStrictEqual([
      'h264-sw',
      'h264-hw',
      'h264-auto',
      'av1-sw',
      'av1-hw',
      'av1-auto',
    ]);
    expect(ALL_CASES.every((c) => (c.label === 'AV1') === (c.mux === 'av1'))).toBe(true);
  });
});
