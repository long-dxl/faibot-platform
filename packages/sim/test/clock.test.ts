// SPDX-License-Identifier: Apache-2.0
// ManualClock: mặc định `sleep` tua ngay; `ordered` cho các lần chờ chồng nhau dậy theo thứ tự thời gian.
import { describe, expect, it } from 'vitest';
import { ManualClock } from '../src/index.ts';

describe('ManualClock', () => {
  it('clock.manual.default: sleep tua ngay', async () => {
    const c = new ManualClock();
    await c.sleep(10);
    expect(c.now()).toBe(10);
  });

  it('clock.manual.ordered: hai bên chờ chồng nhau dậy theo mốc, bên chờ ngắn thấy đồng hồ ở mốc của mình', async () => {
    const c = new ManualClock(0, { ordered: true });
    const seen: [string, number][] = [];
    const a = (async () => {
      await c.sleep(12);
      seen.push(['a', c.now()]);
    })();
    const b = (async () => {
      await c.sleep(1);
      seen.push(['b', c.now()]);
      await c.sleep(1);
      seen.push(['b', c.now()]);
    })();
    await Promise.all([a, b]);
    expect(seen).toEqual([
      ['b', 1],
      ['b', 2],
      ['a', 12],
    ]);
  });
});
