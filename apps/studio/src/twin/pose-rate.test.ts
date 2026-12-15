// SPDX-License-Identifier: Apache-2.0
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { pushPose } from './pose-rate.ts';

describe('pushPose', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('không giới hạn thì đẩy ngay mọi lần', () => {
    const last = { current: 0 };
    const apply = vi.fn();
    pushPose(last, undefined, apply, () => 5);
    pushPose(last, undefined, apply, () => 6);
    expect(apply).toHaveBeenCalledTimes(2);
  });

  it('0 Hz: giữ nguyên tư thế, không đẩy', () => {
    const apply = vi.fn();
    pushPose({ current: 0 }, 0, apply, () => 5000);
    vi.runAllTimers();
    expect(apply).not.toHaveBeenCalled();
  });

  it('10 Hz: lần trong 100 ms được hẹn, lần hẹn sau đè lần trước, chỉ đẩy tư thế mới nhất', () => {
    let t = 1000;
    const now = () => t;
    const last = { current: 0 };
    const seen: string[] = [];
    pushPose(last, 10, () => seen.push('a'), now);
    expect(seen).toEqual(['a']);
    t = 1030;
    const cancelB = pushPose(last, 10, () => seen.push('b'), now);
    t = 1060;
    cancelB();
    pushPose(last, 10, () => seen.push('c'), now);
    vi.advanceTimersByTime(39);
    expect(seen).toEqual(['a']);
    t = 1100;
    vi.advanceTimersByTime(1);
    expect(seen).toEqual(['a', 'c']);
    expect(last.current).toBe(1100);
  });
});
