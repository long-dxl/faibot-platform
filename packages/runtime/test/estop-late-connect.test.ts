// SPDX-License-Identifier: Apache-2.0
// Dừng khẩn tới khi connect đang dở (đã qua kiểm `estopping`, đang đọc torque): tay vào `arms` sau lượt dừng
// khẩn vẫn phải nhận đường khẩn và chốt bus, ArmInfo.torque không báo tắt khi torque thật còn bật. Phiên giữ
// `estopping` tới khi tay đó xong: không phát `estopped` khi còn tay chưa xác nhận tắt, kể cả tay đang connect.
import { describe, expect, it } from 'vitest';
import { Runtime, VirtualClock } from '../src/index.ts';
import { connectArm, harness } from './fakes.ts';

/** Leader đã kết nối; connect follower, dừng khẩn chen vào lúc runtime đọc torque của follower. */
async function lateConnect(estopMode: 'ok' | 'unconfirmed', readDelayMs = 0) {
  const clock = new VirtualClock();
  const h = harness(clock);
  const rt = new Runtime(h.deps);
  await connectArm(clock, rt, h, 'leader');
  h.follower.torque = true;
  h.follower.estopMode = estopMode;
  const read = h.follower.readTorque.bind(h.follower);
  let estop: Promise<void> | null = null;
  h.follower.readTorque = async () => {
    estop ??= rt.estop();
    if (readDelayMs > 0) await clock.sleepUntil(clock.now() + readDelayMs);
    return read();
  };
  const info = await clock.drive(rt.connect(h.req('follower')), 6_000);
  expect(estop).not.toBeNull();
  await clock.drive(estop!, 2_000);
  return { clock, rt, info, ...h };
}

const states = (s: { events: { 'runtime.state': { payload: { state: string } }[] } }) =>
  s.events['runtime.state'].map((e) => e.payload.state);

describe('connect đang dở lúc dừng khẩn (F2)', () => {
  it('tay vào sau lượt dừng khẩn vẫn nhận gói khẩn, bus chốt; xác nhận thì estopped', async () => {
    const s = await lateConnect('ok');
    expect(s.follower.forcedOff).toBeGreaterThan(0);
    expect(s.follower.halted).toBe(true);
    expect(s.follower.torque).toBe(false);
    expect(s.rt.armInfo('follower')?.torque).toBe(false);
    expect(await s.rt.getState()).toBe('estopped');
    // `estopped` chỉ phát một lần, sau khi tay vào muộn đã nhận đường khẩn
    expect(states(s)).toEqual(['estopping', 'estopped']);
    // reset gỡ chốt cả tay vào muộn
    await s.clock.drive(s.rt.reset(), 2_000);
    expect(await s.rt.getState()).toBe('idle');
    expect([s.leader.resumes, s.follower.resumes]).toEqual([1, 1]);
  });

  it('đường khẩn của tay vào muộn không xác nhận: fault, báo bật, reset giữ fault', async () => {
    const s = await lateConnect('unconfirmed');
    expect(s.follower.forcedOff).toBeGreaterThan(0);
    expect(s.follower.halted).toBe(true);
    expect(s.follower.torque).toBe(true);
    expect(s.rt.armInfo('follower')?.torque).toBe(true);
    expect(await s.rt.getState()).toBe('fault');
    // Leader xác nhận trước nhưng phiên chờ tay vào muộn: không qua `estopped`.
    expect(states(s)).toEqual(['estopping', 'fault']);
    expect(s.events['runtime.state'].at(-1)?.payload).toMatchObject({
      state: 'fault',
      error: { code: 'runtime.estop_incomplete' },
    });
    const last = s.events['runtime.error'].at(-1)?.payload;
    expect(last).toMatchObject({
      code: 'runtime.estop_incomplete',
      detail: { roles: 'follower', action: 'unplug_power' },
    });
    await expect(s.clock.drive(s.rt.reset(), 2_000)).rejects.toMatchObject({
      code: 'runtime.estop_incomplete',
    });
    expect(await s.rt.getState()).toBe('fault');
    expect(s.rt.armInfo('follower')?.torque).toBe(true);
  });

  it('connect treo quá hạn dừng khẩn: fault (tay đang connect tính là chưa xác nhận), không qua estopped', async () => {
    const s = await lateConnect('ok', 1_000);
    expect(states(s)).toEqual(['estopping', 'fault']);
    expect(s.events['runtime.error'].at(0)?.payload).toMatchObject({
      code: 'runtime.estop_incomplete',
      detail: { roles: 'follower', sent: false, action: 'unplug_power' },
    });
    // Connect xong muộn vẫn nhận đường khẩn; xác nhận rồi thì reset về idle.
    expect(s.follower.halted).toBe(true);
    expect(s.rt.armInfo('follower')?.torque).toBe(false);
    expect(await s.rt.getState()).toBe('fault');
    await s.clock.drive(s.rt.reset(), 2_000);
    expect(await s.rt.getState()).toBe('idle');
  });

  it('dừng khẩn ngay sau khi gọi connect (chưa tới bước đọc torque): không qua estopped', async () => {
    const clock = new VirtualClock();
    const h = harness(clock);
    const rt = new Runtime(h.deps);
    await connectArm(clock, rt, h, 'leader');
    h.follower.torque = true;
    h.follower.estopMode = 'unconfirmed';
    const connecting = rt.connect(h.req('follower'));
    connecting.catch(() => undefined);
    await clock.drive(Promise.resolve(), 2);
    const estop = rt.estop();
    await clock.drive(Promise.all([connecting, estop]), 6_000);
    expect(states({ events: h.events })).toEqual(['estopping', 'fault']);
    expect(rt.armInfo('follower')?.torque).toBe(true);
  });
});
