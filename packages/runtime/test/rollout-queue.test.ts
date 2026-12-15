// SPDX-License-Identifier: Apache-2.0
// WP-504: ngữ nghĩa thời gian của hàng đợi action (C11): bước i ứng với tick `chunk.tick + i`; cụm muộn bỏ
// bước đã qua; cụm mới ghi đè phần còn lại từ tick đầu chưa thực thi; không nhận NaN.
import type { ActionChunk } from '@faibotic/contracts';
import { describe, expect, it } from 'vitest';
import { ActionQueue } from '../src/rollout/index.ts';

/** Cụm 1 khớp, giá trị = 1000·id + i để biết bước nào của cụm nào. */
function chunk(id: number, tick: number, steps: number, dim = 1): ActionChunk {
  const actions = new Float32Array(steps * dim);
  for (let i = 0; i < steps; i++)
    for (let j = 0; j < dim; j++) actions[i * dim + j] = 1000 * id + i;
  return { tick, steps, actionDim: dim, actions, inferenceMs: 1 };
}

const v = (a: Float32Array | null) => (a === null ? null : a[0]);

describe('ActionQueue', () => {
  it('bước i của cụm ứng với tick chunk.tick + i; hết cụm thì cạn', () => {
    const q = new ActionQueue(1);
    expect(q.accept(chunk(1, 0, 3), 0)).toEqual({ ok: true, dropped: 0, length: 3 });
    expect(q.remaining(0)).toBe(3);
    expect([0, 1, 2, 3].map((t) => v(q.take(t)))).toEqual([1000, 1001, 1002, null]);
    expect(q.remaining(4)).toBe(0);
  });

  it('cụm tới muộn: bỏ các bước có tick đã qua', () => {
    const q = new ActionQueue(1);
    const r = q.accept(chunk(1, 10, 5), 13);
    expect(r).toEqual({ ok: true, dropped: 3, length: 2 });
    expect(v(q.take(13))).toBe(1003);
    expect(v(q.take(14))).toBe(1004);
    expect(q.take(15)).toBeNull();
  });

  it('cụm mới ghi đè phần còn lại của cụm cũ từ tick đầu chưa thực thi (không trộn)', () => {
    const q = new ActionQueue(1);
    q.accept(chunk(1, 0, 10), 0);
    for (let t = 0; t < 4; t++) q.take(t);
    // Cụm 2 trả lời quan sát ở tick 2 (tới lúc tick 4): bước 0, 1 của nó (tick 2, 3) đã qua.
    expect(q.accept(chunk(2, 2, 10), 4)).toEqual({ ok: true, dropped: 2, length: 8 });
    expect(v(q.take(4))).toBe(2002);
    expect(q.remaining(5)).toBe(7);
  });

  it('cụm quá muộn (mọi bước đã qua) bị từ chối, cụm cũ giữ nguyên', () => {
    const q = new ActionQueue(1);
    q.accept(chunk(1, 0, 20), 0);
    for (let t = 0; t < 10; t++) q.take(t);
    expect(q.accept(chunk(2, 2, 5), 10)).toEqual({ ok: false, reason: 'stale' });
    expect(v(q.take(10))).toBe(1010);
  });

  it('tick không lùi: lấy lại tick cũ thì đi tiếp từ tick kế', () => {
    const q = new ActionQueue(1);
    q.accept(chunk(1, 0, 5), 0);
    q.take(2);
    expect(v(q.take(1))).toBe(1003);
    expect(q.nextTick).toBe(4);
  });

  it('nhiều khớp: trả đúng hàng của bước', () => {
    const q = new ActionQueue(3);
    q.accept(chunk(1, 0, 2, 3), 0);
    expect([...q.take(1)!]).toEqual([1001, 1001, 1001]);
  });

  it('sai chiều hoặc có NaN/vô cực: từ chối, không bao giờ vào hàng đợi', () => {
    const q = new ActionQueue(2);
    expect(q.accept(chunk(1, 0, 3, 1), 0)).toEqual({ ok: false, reason: 'shape' });
    const bad = chunk(1, 0, 3, 2);
    bad.actions[3] = Number.NaN;
    expect(q.accept(bad, 0)).toEqual({ ok: false, reason: 'not_finite' });
    const inf = chunk(1, 0, 3, 2);
    inf.actions[0] = Number.POSITIVE_INFINITY;
    expect(q.accept(inf, 0)).toEqual({ ok: false, reason: 'not_finite' });
    expect(q.accept({ ...chunk(1, 0, 1, 2), steps: 0 }, 0)).toEqual({ ok: false, reason: 'shape' });
    expect(q.take(0)).toBeNull();
  });

  it('tick của cụm không phải số nguyên hữu hạn: từ chối, hàng đợi giữ nguyên', () => {
    const q = new ActionQueue(1);
    q.accept(chunk(1, 0, 5), 0);
    for (const tick of [Number.NaN, Number.POSITIVE_INFINITY, -Infinity, 1.5, 2 ** 60]) {
      expect(q.accept({ ...chunk(2, 0, 5), tick }, 0)).toEqual({ ok: false, reason: 'tick' });
    }
    expect(v(q.take(0))).toBe(1000);
    expect(q.remaining(1)).toBe(4);
  });

  it('cụm được chép: bên gọi sửa mảng gốc không đổi hàng đợi', () => {
    const q = new ActionQueue(1);
    const c = chunk(1, 0, 2);
    q.accept(c, 0);
    c.actions[0] = 42;
    expect(v(q.take(0))).toBe(1000);
  });

  it('clear() xoá hết', () => {
    const q = new ActionQueue(1);
    q.accept(chunk(1, 0, 5), 0);
    q.clear();
    expect(q.remaining(0)).toBe(0);
    expect(q.take(0)).toBeNull();
  });
});
