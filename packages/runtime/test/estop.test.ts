// SPDX-License-Identifier: Apache-2.0
// T2.6 (WP-207 phần runtime): dừng khẩn có xác nhận qua đường thật trên twin; trạng thái `estopping`, reset
// chỉ gỡ chốt khi đường khẩn xác nhận, bus.halted không thành lỗi. Thêm phần máy trạng thái trên tay giả.
import { describe, expect, it } from 'vitest';
import { Runtime, VirtualClock } from '../src/index.ts';
import { MAP as FAKE_MAP, connectArm, harness } from './fakes.ts';
import {
  BROADCAST,
  MAP,
  P,
  READ,
  SYNC_READ,
  TORQUE_ENABLE,
  WRITE,
  connectTwin,
  torques,
  twin,
  type Twin,
} from './twin-rig.ts';
import { rng } from './fakes.ts';

const isTorqueOff = (instr: number, params: Uint8Array) =>
  instr === WRITE && params[0] === TORQUE_ENABLE && params[1] === 0;

async function teleop(s: Twin) {
  await connectTwin(s);
  await s.clock.drive(s.rt.startTeleop({ map: MAP, fps: 30 }));
}

describe('T2.6 dừng khẩn trên twin (HAL SO-101, StsBus, VirtualStsBus)', () => {
  it('T2.6a dừng khẩn giữa một SYNC_READ, gói broadcast đầu bị mất: torque tắt ở mọi servo ≤ 200 ms, estopped', async () => {
    let armed = false;
    let firstDropped = false;
    let t0 = -1;
    const holder: { s?: Twin } = {};
    const s = twin({
      bus: {
        follower: {
          dropRequest: (r) => {
            if (!firstDropped && r.id === BROADCAST && isTorqueOff(r.instruction, r.params)) {
              firstDropped = true;
              return true;
            }
            return false;
          },
        },
      },
      onRequest: (role, r) => {
        if (armed && role === 'follower' && r.instruction === SYNC_READ) {
          armed = false;
          t0 = r.atMs;
          void holder.s!.rt.estop();
        }
      },
    });
    holder.s = s;
    await teleop(s);
    await s.clock.runFor(1_000);
    armed = true;
    await s.clock.runFor(1_000);
    expect(t0).toBeGreaterThan(0);
    expect(firstDropped).toBe(true);
    // thời điểm servo cuối cùng tắt torque, đọc trên nhật ký nhận của bus ảo
    const offAt = s.rig
      .arm('follower')
      .bus.received.filter((r) => r.lost === null && isTorqueOff(r.instruction, r.params))
      .map((r) => r.atMs);
    expect(offAt.length).toBeGreaterThan(0);
    expect(Math.min(...offAt) - t0).toBeLessThanOrEqual(200);
    expect(torques(s, 'follower')).toEqual([0, 0, 0, 0, 0, 0]);
    expect(torques(s, 'leader')).toEqual([0, 0, 0, 0, 0, 0]);
    expect(await s.rt.getState()).toBe('estopped');
    expect(s.states().slice(-2)).toEqual(['estopping', 'estopped']);
    expect(s.events['runtime.error'].map((e) => e.payload.code)).not.toContain('bus.halted');
  });

  it('T2.6b bus treo (servo không trả lời, mutex đang giữ): gói tắt torque ra transport ≤ 1 tick sau lúc gọi', async () => {
    let hang = false;
    const s = twin({ bus: { follower: { dropRequest: () => hang } } });
    await teleop(s);
    await s.clock.runFor(1_000);
    hang = true;
    await s.clock.runFor(5);
    const t0 = s.clock.now();
    await s.clock.drive(s.rt.estop(), 2_000);
    const sent = s.rig
      .arm('follower')
      .bus.received.find(
        (r) => r.atMs >= t0 && r.id === BROADCAST && isTorqueOff(r.instruction, r.params),
      );
    expect(sent).toBeDefined();
    expect(sent!.atMs - t0).toBeLessThanOrEqual(P);
    // servo im: không xác nhận được, không báo estopped
    expect(s.states()).not.toContain('estopped');
    expect(await s.rt.getState()).toBe('fault');
    console.info(
      `T2.6b: gói khẩn ra dây sau ${(sent!.atMs - t0).toFixed(2)} ms; estop trả về sau ${(s.clock.now() - t0).toFixed(1)} ms`,
    );
  });

  it('T2.6c bus nuốt mọi gói ghi: fault runtime.estop_incomplete, chuỗi runtime.state không có estopped', async () => {
    let swallow = false;
    const s = twin({
      bus: { follower: { dropRequest: (r) => swallow && r.instruction === WRITE } },
    });
    await teleop(s);
    await s.clock.runFor(1_000);
    swallow = true;
    await s.clock.drive(s.rt.estop(), 2_000);
    expect(s.states()).not.toContain('estopped');
    const last = s.events['runtime.state'].at(-1)!.payload;
    expect(last.state).toBe('fault');
    expect(last.error?.code).toBe('runtime.estop_incomplete');
    expect(last.error?.detail).toMatchObject({
      roles: 'follower',
      action: 'unplug_power',
      sent: true,
    });
    expect(String(last.error?.detail?.motors)).toContain('follower.shoulder_pan');
    // reset: đường khẩn vẫn không xác nhận → giữ fault và chốt
    await expect(s.clock.drive(s.rt.reset(), 2_000)).rejects.toMatchObject({
      code: 'runtime.estop_incomplete',
    });
    expect(await s.rt.getState()).toBe('fault');
    // bus hết nuốt: reset xác nhận, gỡ chốt, về idle
    swallow = false;
    await s.clock.drive(s.rt.reset(), 2_000);
    expect(await s.rt.getState()).toBe('idle');
    expect(torques(s, 'follower')).toEqual([0, 0, 0, 0, 0, 0]);
  });

  it('T2.6d sau khi chốt bật, bus chỉ nhận gói khẩn và gói đọc lại Torque_Enable tới reset; readTorque bị từ chối bằng bus.halted', async () => {
    const s = twin();
    await teleop(s);
    await s.clock.runFor(1_000);
    const bus = s.rig.arm('follower').bus;
    const t0 = s.clock.now();
    await s.clock.drive(s.rt.estop());
    await s.clock.runFor(3_000);
    // lệnh thường trong lúc chốt: bị từ chối, không có gói nào ra bus
    await expect(
      s.clock.drive(s.rt.setTorque({ role: 'follower', on: false })),
    ).rejects.toMatchObject({
      code: 'bus.halted',
    });
    await expect(s.clock.drive(s.rt.readCalibration('follower'))).rejects.toMatchObject({
      code: 'bus.halted',
    });
    const tReset = s.clock.now();
    const during = bus.received.filter((r) => r.atMs >= t0 && r.atMs < tReset);
    const allowed = (r: (typeof during)[number]) =>
      isTorqueOff(r.instruction, r.params) ||
      ((r.instruction === SYNC_READ || r.instruction === READ) && r.params[0] === TORQUE_ENABLE);
    // gói đầu tiên sau mốc có thể là gói của tick đang dở (đã ra dây trước chốt)
    const firstKhan = during.findIndex((r) => isTorqueOff(r.instruction, r.params));
    const after = during.slice(firstKhan);
    expect(firstKhan).toBeGreaterThanOrEqual(0);
    expect(after.filter((r) => !allowed(r))).toEqual([]);
    // reset: gọi lại đường khẩn (thêm gói khẩn), xác nhận rồi mới gỡ chốt
    await s.clock.drive(s.rt.reset());
    expect(await s.rt.getState()).toBe('idle');
    const inReset = bus.received.filter((r) => r.atMs >= tReset);
    expect(inReset.some((r) => isTorqueOff(r.instruction, r.params))).toBe(true);
    // sau reset dùng lại bình thường
    await s.clock.drive(s.rt.startTeleop({ map: MAP, fps: 30 }));
    await s.clock.runFor(500);
    expect(await s.rt.getState()).toBe('teleop');
    await s.clock.drive(s.rt.stop());
  });

  it('T2.6e 1.000 lần dừng khẩn ở thời điểm ngẫu nhiên lúc teleop: mọi gói bus ảo nhận đúng khung, 0 byte xen', async () => {
    const s = twin({ bus: { follower: { collisions: true }, leader: { collisions: true } } });
    await connectTwin(s);
    const r = rng(2026);
    let packets = 0;
    let estopped = 0;
    for (let i = 0; i < 1_000; i++) {
      await s.clock.drive(s.rt.startTeleop({ map: MAP, fps: 30 }));
      await s.clock.runFor(40 + r() * 200);
      await s.clock.drive(s.rt.estop(), 2_000);
      if ((await s.rt.getState()) === 'estopped') estopped++;
      await s.clock.drive(s.rt.reset(), 2_000);
    }
    for (const role of ['leader', 'follower'] as const) {
      const bus = s.rig.arm(role).bus;
      expect(bus.corruptedRequests, role).toBe(0);
      expect(bus.garbageBytes, role).toBe(0);
      packets += bus.received.length;
    }
    console.info(
      `T2.6e: 1000 lần dừng khẩn, ${estopped} lần estopped, 0 gói sai checksum, 0 byte rác (nhật ký giữ ${packets} gói cuối)`,
    );
    expect(estopped).toBe(1_000);
  }, 300_000);
});

describe('máy trạng thái dừng khẩn (tay giả)', () => {
  it('estopping phát trước, mọi lệnh khác bị từ chối; estop gọi lại khi đang dừng dùng chung kết quả', async () => {
    const clock = new VirtualClock();
    const h = harness(clock);
    const rt = new Runtime(h.deps);
    await connectArm(clock, rt, h, 'leader');
    await connectArm(clock, rt, h, 'follower');
    h.follower.estopMode = 'unconfirmed';
    const p1 = rt.estop();
    expect(h.follower.halted).toBe(true); // chốt bật đồng bộ
    expect(await rt.getState()).toBe('estopping');
    const p2 = rt.estop();
    expect(h.follower.forcedOff).toBe(2); // gói khẩn thêm
    for (const call of [
      () => rt.setTorque({ role: 'follower', on: false }),
      () => rt.readCalibration('follower'),
      () => rt.startTeleop({ map: FAKE_MAP, fps: 30 }),
      () => rt.stop(),
    ]) {
      await expect(clock.drive(call().then(() => undefined))).rejects.toMatchObject({
        code: 'runtime.invalid_state',
      });
    }
    await clock.drive(Promise.all([p1, p2]), 2_000);
    expect(await rt.getState()).toBe('fault');
  });

  it('reset chỉ resume khi mọi tay xác nhận; không thì giữ chốt và fault', async () => {
    const clock = new VirtualClock();
    const h = harness(clock);
    const rt = new Runtime(h.deps);
    await connectArm(clock, rt, h, 'leader');
    await connectArm(clock, rt, h, 'follower');
    h.follower.estopMode = 'unconfirmed';
    await clock.drive(rt.estop(), 2_000);
    await expect(clock.drive(rt.reset(), 2_000)).rejects.toMatchObject({
      code: 'runtime.estop_incomplete',
    });
    expect([h.leader.resumes, h.follower.resumes]).toEqual([0, 0]);
    expect(h.follower.halted).toBe(true);
    expect(await rt.getState()).toBe('fault');
    h.follower.estopMode = 'ok';
    await clock.drive(rt.reset(), 2_000);
    expect([h.leader.resumes, h.follower.resumes]).toEqual([1, 1]);
    expect(await rt.getState()).toBe('idle');
  });

  it('dừng khẩn trong hạn giữ sau fault: huỷ hạn giữ, không báo bus.halted hay watchdog thêm', async () => {
    const clock = new VirtualClock();
    const h = harness(clock, { leader: { trajectory: () => ({ 'shoulder_pan.pos': 1 }) } });
    const rt = new Runtime(h.deps);
    await connectArm(clock, rt, h, 'leader');
    await connectArm(clock, rt, h, 'follower');
    await clock.drive(rt.startTeleop({ map: FAKE_MAP, fps: 30 }));
    await clock.runFor(500);
    h.leader.unplug('error');
    await clock.runFor(300);
    expect(await rt.getState()).toBe('fault');
    const n = h.events['runtime.error'].length;
    await clock.drive(rt.estop(), 2_000);
    await clock.runFor(5_000);
    const codes = h.events['runtime.error'].slice(n).map((e) => e.payload.code);
    expect(codes).not.toContain('bus.halted');
    expect(codes).not.toContain('runtime.watchdog');
  });
});
