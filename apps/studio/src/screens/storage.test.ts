// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { formatBytes, freeBytes } from './storage.tsx';

describe('dung lượng', () => {
  it('đổi byte sang chữ kiểu Việt', () => {
    expect(formatBytes(512)).toBe('512 B');
    expect(formatBytes(1536)).toBe('1,5 KB');
    expect(formatBytes(500 * 1024 ** 2)).toBe('500 MB');
    expect(formatBytes(2.25 * 1024 ** 3)).toBe('2,3 GB');
  });
  it('còn trống không âm', () => {
    expect(freeBytes(null)).toBeNull();
    expect(freeBytes({ usageBytes: 10, quotaBytes: 5, persisted: false })).toBe(0);
  });
});
