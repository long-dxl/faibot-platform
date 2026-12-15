// SPDX-License-Identifier: Apache-2.0
// WP-308a: `take` giao khung mới nhất ≤ t, `null` khi không có khung mới hơn khung đã giao, 0 khung rò
// (mọi khung được đóng đúng một lần, bởi slot hoặc bởi bên nhận).
import { describe, expect, it } from 'vitest';
import { FrameSlot } from './frame-slot.ts';
import { takeFrames } from './take.ts';

class Frame {
  closed = 0;
  constructor(readonly t: number) {}
  close() {
    this.closed++;
  }
}

function slots(...names: string[]): Map<string, FrameSlot<Frame>> {
  return new Map(names.map((n) => [n, new FrameSlot<Frame>(2)]));
}

describe('takeFrames (C8 take)', () => {
  it('giao khung mới nhất có tCaptureMs ≤ t, giữ khung mới hơn cho tick sau', () => {
    const s = slots('up');
    const a = new Frame(100);
    const b = new Frame(140);
    s.get('up')!.push({ frame: a, tCaptureMs: 100 });
    s.get('up')!.push({ frame: b, tCaptureMs: 140 });
    const r = takeFrames(s, { type: 'take', tick: 7, t: 120, cameras: ['up'] });
    expect(r.reply).toMatchObject({ type: 'taken', tick: 7 });
    expect(r.reply.frames['up']).toEqual({ frame: a, camera: 'up', tick: 7, tCaptureMs: 100 });
    expect(r.transfer).toEqual([a]);
    expect(s.get('up')!.open).toBe(1);
    expect(b.closed).toBe(0);
  });

  it('null khi không có khung mới hơn khung đã giao, và khi camera chưa mở', () => {
    const s = slots('up');
    s.get('up')!.push({ frame: new Frame(10), tCaptureMs: 10 });
    expect(
      takeFrames(s, { type: 'take', tick: 1, t: 20, cameras: ['up'] }).reply.frames['up'],
    ).not.toBeNull();
    const again = takeFrames(s, { type: 'take', tick: 2, t: 53, cameras: ['up', 'side'] });
    expect(again.reply.frames).toEqual({ up: null, side: null });
    expect(again.transfer).toEqual([]);
  });

  it('khung chụp sau t không bị giao sớm', () => {
    const s = slots('up');
    s.get('up')!.push({ frame: new Frame(200), tCaptureMs: 200 });
    expect(
      takeFrames(s, { type: 'take', tick: 1, t: 199.9, cameras: ['up'] }).reply.frames['up'],
    ).toBeNull();
  });

  it('0 khung rò qua 3000 tick hai camera, khung đến lệch nhịp tick', () => {
    const s = slots('up', 'side');
    const all: Frame[] = [];
    let given = 0;
    for (let tick = 0; tick < 3000; tick++) {
      const t = tick * 33.3;
      // Camera up 30 fps lệch pha, camera side 25 fps.
      for (const [name, period, phase] of [
        ['up', 33.3, 5],
        ['side', 40, 11],
      ] as const) {
        const k = Math.floor((t - phase) / period);
        const tc = phase + k * period;
        if (k >= 0 && tc > t - 33.3) {
          const f = new Frame(tc);
          all.push(f);
          s.get(name)!.push({ frame: f, tCaptureMs: tc });
        }
      }
      const r = takeFrames(s, { type: 'take', tick, t, cameras: ['up', 'side'] });
      for (const e of Object.values(r.reply.frames)) {
        if (e === null) continue;
        expect(e.tCaptureMs).toBeLessThanOrEqual(t);
        e.frame.close(); // bên nhận đóng khung đã nhận
        given++;
      }
      for (const slot of s.values()) expect(slot.open).toBeLessThanOrEqual(2);
    }
    for (const slot of s.values()) slot.clear();
    expect(given).toBeGreaterThan(5000);
    expect(all.filter((f) => f.closed !== 1)).toEqual([]);
  });
});
