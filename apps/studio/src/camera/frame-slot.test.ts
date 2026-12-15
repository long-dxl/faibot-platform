// SPDX-License-Identifier: Apache-2.0
// T2.5 (phần logic): mỗi khung đóng đúng một lần; số khung mở không vượt sức chứa; tick lấy khung
// mới nhất có tCapture ≤ t; khung mới hơn tick ở lại cho tick sau.
import { describe, expect, it } from 'vitest';
import { FrameSlot } from './frame-slot.ts';

class Frame {
  closed = 0;
  constructor(readonly id: number) {}
  close() {
    this.closed++;
  }
}

const mk = (id: number, t: number) => ({ frame: new Frame(id), tCaptureMs: t });

describe('FrameSlot', () => {
  it('giữ tối đa 2 khung; khung bị đẩy ra được đóng đúng một lần', () => {
    const slot = new FrameSlot<Frame>(2);
    const all = Array.from({ length: 1000 }, (_, i) => mk(i, i * 33));
    for (const f of all) {
      slot.push(f);
      expect(slot.open).toBeLessThanOrEqual(2);
    }
    slot.clear();
    slot.clear();
    expect(all.every((f) => f.frame.closed === 1)).toBe(true);
    expect(slot.droppedCount).toBe(998);
  });

  it('tick lấy khung mới nhất ≤ t, đóng khung cũ hơn, giữ khung mới hơn', () => {
    const slot = new FrameSlot<Frame>(3);
    const a = mk(1, 100);
    const b = mk(2, 133);
    const c = mk(3, 166);
    slot.push(a);
    slot.push(b);
    slot.push(c);
    const got = slot.take(150);
    expect(got?.frame.id).toBe(2);
    expect(a.frame.closed).toBe(1);
    expect(b.frame.closed).toBe(0); // bên gọi giữ quyền và tự đóng
    expect(slot.open).toBe(1);
    expect(slot.take(120)).toBeNull();
    expect(slot.take(200)?.frame.id).toBe(3);
    expect(slot.open).toBe(0);
  });

  it('latest không giao quyền sở hữu', () => {
    const slot = new FrameSlot<Frame>();
    const a = mk(1, 10);
    slot.push(a);
    expect(slot.latest()?.frame).toBe(a.frame);
    expect(slot.open).toBe(1);
    expect(() => new FrameSlot<Frame>(0)).toThrow(RangeError);
  });
});
