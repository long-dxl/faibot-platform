// SPDX-License-Identifier: Apache-2.0
// ArmInfo.torque sau dừng khẩn không trọn: tay chưa xác nhận tắt luôn báo bật (true), kể cả khi runtime
// đã đọc thấy tắt trước đó. Bất biến chung: torque thật bật thì ArmInfo.torque phải là true.
import { describe, expect, it } from 'vitest';
import type { ArmRole } from '@faibotic/contracts';
import { Runtime, VirtualClock } from '../src/index.ts';
import { connectArm, harness } from './fakes.ts';

const ROLES: readonly ArmRole[] = ['leader', 'follower'];

async function setup() {
  const clock = new VirtualClock();
  const h = harness(clock);
  const rt = new Runtime(h.deps);
  await connectArm(clock, rt, h, 'leader');
  await connectArm(clock, rt, h, 'follower');
  return { clock, rt, ...h };
}

type Setup = Awaited<ReturnType<typeof setup>>;

/** Bất biến: tay còn kết nối mà torque thật bật thì ArmInfo.torque phải là true. */
function expectNoFalseOff(s: Setup, when: string): void {
  for (const role of ROLES) {
    const info = s.rt.armInfo(role);
    if (info && s[role].torque) expect(info.torque, `${when}: ${role}`).toBe(true);
  }
}

/**
 * Runtime đọc thấy tay tắt (ArmInfo.torque = false), sau đó servo bật lại mà runtime không biết, như HAL
 * bật lại torque kiểu soft start sau lần đọc cuối. Dừng khẩn không xác nhận được thì không được giữ giá trị cũ.
 * Đây là điều kiện đầu cố ý trái bất biến; bất biến chỉ kiểm từ sự kiện đầu tiên của runtime trở đi.
 */
async function staleOff(s: Setup, role: ArmRole): Promise<void> {
  await s.clock.drive(s.rt.setTorque({ role, on: false }));
  expect(s.rt.armInfo(role)?.torque).toBe(false);
  s[role].torque = true;
}

describe('ArmInfo.torque sau dừng khẩn không trọn (tay giả)', () => {
  it('một phần: leader xác nhận tắt báo false, follower chưa xác nhận báo true', async () => {
    const s = await setup();
    await staleOff(s, 'leader');
    await staleOff(s, 'follower');
    s.follower.estopMode = 'unconfirmed';
    await s.clock.drive(s.rt.estop(), 2_000);
    expect(await s.rt.getState()).toBe('fault');
    expect(s.leader.torque).toBe(false);
    expect(s.follower.torque).toBe(true);
    expect(s.rt.armInfo('leader')?.torque).toBe(false);
    expect(s.rt.armInfo('follower')?.torque).toBe(true);
    expectNoFalseOff(s, 'sau dừng khẩn');
  });

  it('dừng khẩn lần hai khi lần đầu chưa xác nhận: follower vẫn báo true', async () => {
    const s = await setup();
    await staleOff(s, 'follower');
    s.follower.estopMode = 'unconfirmed';
    await s.clock.drive(s.rt.estop(), 2_000);
    expectNoFalseOff(s, 'dừng khẩn lần một');
    await s.clock.drive(s.rt.estop(), 2_000);
    expect(await s.rt.getState()).toBe('fault');
    expect(s.rt.armInfo('follower')?.torque).toBe(true);
    expectNoFalseOff(s, 'dừng khẩn lần hai');
  });

  it('reset khi chưa xác nhận: vẫn fault, giữ chốt, follower vẫn báo true', async () => {
    const s = await setup();
    await staleOff(s, 'follower');
    s.follower.estopMode = 'unconfirmed';
    await s.clock.drive(s.rt.estop(), 2_000);
    expectNoFalseOff(s, 'sau dừng khẩn');
    await expect(s.clock.drive(s.rt.reset(), 2_000)).rejects.toMatchObject({
      code: 'runtime.estop_incomplete',
    });
    expect(await s.rt.getState()).toBe('fault');
    expect(s.follower.halted).toBe(true);
    expect([s.leader.resumes, s.follower.resumes]).toEqual([0, 0]);
    expect(s.rt.armInfo('follower')?.torque).toBe(true);
    expectNoFalseOff(s, 'sau reset chưa xác nhận');
  });

  it('follower tắt thật rồi reset: về idle, ArmInfo.torque khớp torque thật', async () => {
    const s = await setup();
    await staleOff(s, 'follower');
    s.follower.estopMode = 'unconfirmed';
    await s.clock.drive(s.rt.estop(), 2_000);
    expectNoFalseOff(s, 'sau dừng khẩn');
    s.follower.estopMode = 'ok';
    await s.clock.drive(s.rt.reset(), 2_000);
    expect(await s.rt.getState()).toBe('idle');
    for (const role of ROLES) {
      expect(s.rt.armInfo(role)?.torque, role).toBe(s[role].torque);
    }
    expect(s.follower.torque).toBe(false);
    expectNoFalseOff(s, 'sau reset');
  });
});

/**
 * Tay chưa xác nhận tắt rồi bị ngắt: ngắt cổng không làm servo tắt (IEC 60204-1 §9.2.5.4). Runtime giữ tay đó
 * trong danh sách chưa xác nhận, độc lập với `armInfo`, tới khi kết nối lại và đọc được torque tắt.
 */
describe('tay chưa xác nhận tắt bị ngắt (tay giả)', () => {
  /** Dừng khẩn, follower chưa xác nhận (torque thật bật), rồi ngắt follower. */
  async function estopThenDisconnect(): Promise<Setup> {
    const s = await setup();
    await staleOff(s, 'follower');
    s.follower.estopMode = 'unconfirmed';
    await s.clock.drive(s.rt.estop(), 2_000);
    expectNoFalseOff(s, 'sau dừng khẩn');
    // Bus còn chốt: thiết bị không tắt được torque nên ngắt báo lỗi; tay vẫn bị bỏ khỏi armInfo.
    await expect(s.clock.drive(s.rt.disconnect('follower'), 2_000)).rejects.toMatchObject({
      code: 'bus.halted',
    });
    expect(s.follower.torque).toBe(true);
    expect(s.rt.armInfo('follower')).toBeNull();
    expect(await s.rt.getArm('follower')).toBeNull();
    expect(s.rt.armInfo('leader')).not.toBeNull();
    expect(await s.rt.getState()).toBe('fault');
    expectNoFalseOff(s, 'sau disconnect');
    return s;
  }

  /**
   * Rút nguồn, cắm lại follower: bus mới không còn chốt, torque đọc được là `on`. Phiên còn chốt dừng khẩn nên
   * runtime gọi đường khẩn của tay vừa vào; đường đó chạy theo `estopMode`. Trả ArmInfo của connect.
   */
  async function replug(s: Setup, on: boolean, estopMode: 'ok' | 'unconfirmed') {
    s.follower.halted = false;
    s.follower.torque = on;
    s.follower.estopMode = estopMode;
    const info = await s.clock.drive(s.rt.connect(s.req('follower')), 6_000);
    expect(s.follower.halted).toBe(true);
    expectNoFalseOff(s, 'sau kết nối lại');
    return info;
  }

  const incomplete = {
    code: 'runtime.estop_incomplete',
    error: {
      detail: { roles: 'follower', action: 'unplug_power', disconnected: 'follower' },
    },
  };

  it('disconnect giữ fault; reset vẫn fault, báo rút nguồn kèm tên tay đã ngắt', async () => {
    const s = await estopThenDisconnect();
    const n = s.events['runtime.error'].length;
    await expect(s.clock.drive(s.rt.reset(), 2_000)).rejects.toMatchObject(incomplete);
    expect(await s.rt.getState()).toBe('fault');
    expect(s.leader.halted).toBe(true);
    expect(s.leader.resumes).toBe(0);
    const errs = s.events['runtime.error'].slice(n).map((e) => e.payload);
    expect(errs.at(-1)).toMatchObject(incomplete.error);
    const last = s.events['runtime.state'].at(-1)?.payload;
    expect(last?.state).toBe('fault');
    expect(last?.error?.code).toBe('runtime.estop_incomplete');
    expectNoFalseOff(s, 'sau reset');
  });

  it('dừng khẩn lại sau disconnect (leader xác nhận): vẫn fault, không vào estopped', async () => {
    const s = await estopThenDisconnect();
    await s.clock.drive(s.rt.estop(), 2_000);
    expect(await s.rt.getState()).toBe('fault');
    expect(s.events['runtime.state'].map((e) => e.payload.state)).not.toContain('estopped');
  });

  it('kết nối lại, đọc được torque tắt: reset về idle', async () => {
    const s = await estopThenDisconnect();
    expect((await replug(s, false, 'ok')).torque).toBe(false);
    expect(await s.rt.getState()).toBe('fault');
    await s.clock.drive(s.rt.reset(), 2_000);
    expect(await s.rt.getState()).toBe('idle');
    for (const role of ROLES) expect(s.rt.armInfo(role)?.torque, role).toBe(s[role].torque);
    expectNoFalseOff(s, 'sau reset');
  });

  it('kết nối lại, đường khẩn của tay đó xác nhận tắt, rồi ngắt hẳn: reset về idle', async () => {
    const s = await estopThenDisconnect();
    expect((await replug(s, false, 'ok')).torque).toBe(false);
    // Bus của tay vừa vào cũng bị chốt nên ngắt báo lỗi; tay đã được xác nhận tắt trước đó.
    await expect(s.clock.drive(s.rt.disconnect('follower'), 2_000)).rejects.toMatchObject({
      code: 'bus.halted',
    });
    expect(s.rt.armInfo('follower')).toBeNull();
    await s.clock.drive(s.rt.reset(), 2_000);
    expect(await s.rt.getState()).toBe('idle');
    expectNoFalseOff(s, 'sau reset');
  });

  it('kết nối lại đọc được tắt nhưng đường khẩn không xác nhận: báo bật, ngắt rồi reset vẫn fault', async () => {
    const s = await estopThenDisconnect();
    // Báo cáo đường khẩn thắng lần đọc lúc connect: chưa xác nhận thì coi như còn bật.
    expect((await replug(s, false, 'unconfirmed')).torque).toBe(true);
    expect(await s.rt.getState()).toBe('fault');
    await s.clock.drive(s.rt.disconnect('follower'), 2_000).catch(() => undefined);
    await expect(s.clock.drive(s.rt.reset(), 2_000)).rejects.toMatchObject(incomplete);
    expect(await s.rt.getState()).toBe('fault');
  });

  it('kết nối lại mà torque vẫn bật: vẫn fault tới khi dừng khẩn xác nhận được', async () => {
    const s = await estopThenDisconnect();
    expect((await replug(s, true, 'unconfirmed')).torque).toBe(true);
    expect(await s.rt.getState()).toBe('fault');
    // Đường khẩn của tay vừa cắm lại vẫn không xác nhận: reset giữ fault.
    await expect(s.clock.drive(s.rt.reset(), 2_000)).rejects.toMatchObject({
      code: 'runtime.estop_incomplete',
    });
    expect(await s.rt.getState()).toBe('fault');
    expect(s.rt.armInfo('follower')?.torque).toBe(true);
    expectNoFalseOff(s, 'sau reset chưa xác nhận');
    // Đường khẩn xác nhận tắt thật: reset về idle.
    s.follower.estopMode = 'ok';
    await s.clock.drive(s.rt.reset(), 2_000);
    expect(await s.rt.getState()).toBe('idle');
    expect(s.follower.torque).toBe(false);
    expect(s.rt.armInfo('follower')?.torque).toBe(false);
    expectNoFalseOff(s, 'sau reset');
  });

  it('kết nối lại mà torque vẫn bật rồi ngắt lỗi lần nữa: reset vẫn fault', async () => {
    const s = await estopThenDisconnect();
    expect((await replug(s, true, 'unconfirmed')).torque).toBe(true);
    // Mất USB: ngắt không tắt được torque; tay vẫn chưa từng được xác nhận tắt.
    s.follower.unplug('error');
    await expect(s.clock.drive(s.rt.disconnect('follower'), 2_000)).rejects.toMatchObject({
      code: 'bus.halted',
    });
    expect(s.follower.torque).toBe(true);
    await expect(s.clock.drive(s.rt.reset(), 2_000)).rejects.toMatchObject(incomplete);
    expect(await s.rt.getState()).toBe('fault');
    expectNoFalseOff(s, 'sau reset');
  });
});
