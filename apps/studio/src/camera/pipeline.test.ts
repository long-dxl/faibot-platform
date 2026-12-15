// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { mapMediaError } from './pipeline.ts';

describe('mapMediaError', () => {
  it('đổi lỗi getUserMedia sang mã C8', () => {
    const err = (name: string) => Object.assign(new Error('x'), { name });
    expect(mapMediaError(err('NotAllowedError'))).toBe('camera.permission_denied');
    expect(mapMediaError(err('NotFoundError'))).toBe('camera.not_found');
    expect(mapMediaError(err('NotReadableError'))).toBe('camera.in_use');
    expect(mapMediaError(err('OverconstrainedError'))).toBe('camera.overconstrained');
    expect(mapMediaError('lạ')).toBe('camera.unsupported');
  });
});
