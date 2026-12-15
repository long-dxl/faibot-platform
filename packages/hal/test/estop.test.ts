// SPDX-License-Identifier: Apache-2.0
// WP-207 (phần bus, HAL): dừng khẩn có xác nhận theo PLAN 3.5. Đường khẩn nằm trong StsBus: chốt `halted`,
// WRITE quảng bá Torque_Enable = 0 ngay, gửi lại khi dây lặng, đọc lại từng motor. T2.6a–e đo trên bus ảo ở
// mức thiết bị; trạng thái phiên (`estopping`, `estopped`, `fault`) là phần runtime.
import { mulberry32, RealClock, VirtualStsBus, type VirtualStsBusOptions } from '@faibotic/sim';
import { FakeSerialTransport } from '@faibotic/transport';
import { beforeAll, describe, expect, it } from 'vitest';
import type { FeetechArmDevice } from '../src/index.ts';
import { createSo101Plugin, REAL_CLOCK } from '../src/index.ts';

const WRITE = 0x03;
const READ = 0x02;
const SYNC_READ = 0x82;
const TORQUE_ENABLE = 40;

/** Transport giả bất đồng bộ (`discardInput`, `write` trễ 1 ms) hay đồng bộ; T2.6 chạy với cả hai. */
let asyncTransport = false;

async function setup(o: VirtualStsBusOptions) {
  const vbus = new VirtualStsBus(o);
  for (const s of vbus.servos) s.setRaw('Torque_Enable', 1);
  const t = new FakeSerialTransport(
    vbus,
    asyncTransport
      ? {
          async: {
            delayMs: 1,
            ...(o.clock instanceof RealClock ? {} : { sleep: (ms) => vbus.clock.sleep(ms) }),
          },
        }
      : {},
  );
  await t.open({ baudRate: 1_000_000 });
  const clock =
    o.clock instanceof RealClock
      ? REAL_CLOCK
      : { now: () => vbus.now(), sleep: (ms: number) => vbus.clock.sleep(ms) };
  const plugin = createSo101Plugin('follower', { clock });
  const dev = (await plugin.connect({ transports: { main: t } })) as unknown as FeetechArmDevice;
  return { vbus, dev };
}

const torques = (vbus: VirtualStsBus) => vbus.servos.map((s) => s.getRaw('Torque_Enable'));
const isBroadcastOff = (r: { id: number; instruction: number; params: Uint8Array }) =>
  r.id === 0xfe && r.instruction === WRITE && r.params[0] === TORQUE_ENABLE && r.params[1] === 0;
/** Gói được phép trên dây khi chốt đang bật: gói khẩn quảng bá, SYNC_READ/READ Torque_Enable, ghi Torque_Enable theo ID. */
const isEmergency = (r: { id: number; instruction: number; params: Uint8Array }) =>
  isBroadcastOff(r) ||
  (r.instruction === SYNC_READ && r.params[0] === TORQUE_ENABLE && r.params[1] === 1) ||
  (r.instruction === READ && r.params[0] === TORQUE_ENABLE && r.params[1] === 1) ||
  (r.instruction === WRITE && r.params[0] === TORQUE_ENABLE && r.params[1] === 0);

async function until(cond: () => boolean): Promise<void> {
  for (let i = 0; i < 1000 && !cond(); i++) await Promise.resolve();
  expect(cond()).toBe(true);
}

for (const mode of ['sync', 'async'] as const) {
  describe(`T2.6 dừng khẩn có xác nhận (bus, HAL), transport ${mode}`, () => {
    beforeAll(() => {
      asyncTransport = mode === 'async';
    });

    it('T2.6f: dừng khẩn khi lệnh goal đang chờ discardInput → không gói goal nào ra dây sau gói khẩn', async () => {
      const { vbus, dev } = await setup({});
      const goal = Object.fromEntries(
        ['shoulder_pan', 'shoulder_lift', 'elbow_flex', 'wrist_flex', 'wrist_roll', 'gripper'].map(
          (m) => [m, 2100],
        ),
      );
      for (let k = 0; k < 20; k++) {
        const writing = dev.writeRaw('Goal_Position', goal).catch((e: unknown) => e);
        // lệnh goal đã vào attempt, đang ở await discardInput (chưa ghi gói)
        await Promise.resolve();
        const report = await dev.emergencyTorqueOff();
        const r = await writing;
        if (r instanceof Error) expect(r).toMatchObject({ code: 'bus.halted' });
        expect(report.confirmed).toBe(true);
        dev.resume();
      }
      const rec = vbus.received;
      const firstCast = rec.findIndex(isBroadcastOff);
      expect(firstCast).toBeGreaterThanOrEqual(0);
      // mỗi lượt: sau gói khẩn đầu tiên của lượt, không có SYNC_WRITE Goal_Position nào trước khi resume
      let halted = false;
      let leaked = 0;
      for (const r of rec) {
        if (isBroadcastOff(r)) halted = true;
        else if (r.instruction === 0x83 && r.params[0] === 42 && halted) leaked++;
        if (r.instruction === READ && r.id === 6) halted = false; // đọc lại motor cuối: hết lượt khẩn
      }
      expect(leaked).toBe(0);
    });

    it('T2.6a: dừng khẩn giữa một SYNC_READ, gói quảng bá đầu va gói trả lời và mất → mọi servo tắt ≤ 200 ms, có xác nhận', async () => {
      const { vbus, dev } = await setup({ collisions: true });
      const reading = dev.readRaw('Present_Position').catch((e: unknown) => e);
      await until(() => vbus.received.some((r) => r.instruction === SYNC_READ));
      const t0 = vbus.now();
      const report = await dev.emergencyTorqueOff();
      expect(vbus.now() - t0).toBeLessThanOrEqual(200);
      const casts = vbus.received.filter(isBroadcastOff);
      expect(casts).toHaveLength(2);
      expect(casts[1]!.lost).toBeNull();
      if (mode === 'sync') expect(casts[0]!.lost).toBe('collision');
      expect(torques(vbus)).toEqual([0, 0, 0, 0, 0, 0]);
      expect(report).toEqual({ sent: true, confirmed: true, unconfirmed: [] });
      // bên đang giữ bus nhận lỗi và nhả ra
      expect(await reading).toMatchObject({ code: 'bus.halted' });
    });

    it('T2.6b: bus treo (servo không trả lời, lệnh khác đang chờ) → gói tắt torque ra transport ≤ 33 ms kể từ lúc gọi', async () => {
      const { vbus, dev } = await setup({
        clock: new RealClock(),
        faults: [{ kind: 'drop', probability: 1 }],
      });
      const hung = dev.readCalibration().catch((e: unknown) => e);
      await new Promise((r) => setTimeout(r, 20));
      const t0 = performance.now();
      const p = dev.emergencyTorqueOff();
      while (!vbus.received.some(isBroadcastOff) && performance.now() - t0 < 100) {
        await new Promise((r) => setTimeout(r, 1));
      }
      const firstAt = vbus.received.find(isBroadcastOff)?.atMs ?? Infinity;
      expect(firstAt - t0).toBeLessThanOrEqual(33);
      const report = await p;
      expect(torques(vbus)).toEqual([0, 0, 0, 0, 0, 0]);
      // không đọc lại được: chưa xác nhận, runtime báo runtime.estop_incomplete
      expect(report.sent).toBe(true);
      expect(report.confirmed).toBe(false);
      expect(report.unconfirmed).toHaveLength(6);
      expect(await hung).toMatchObject({ code: 'bus.halted' });
    });

    it('T2.6c: bus ảo nuốt mọi gói ghi → báo cáo chưa xác nhận, nêu đủ motor còn bật; không ném', async () => {
      const { vbus, dev } = await setup({ dropRequest: (r) => r.instruction === WRITE });
      const report = await dev.emergencyTorqueOff();
      expect(torques(vbus)).toEqual([1, 1, 1, 1, 1, 1]);
      expect(report).toEqual({
        sent: true,
        confirmed: false,
        unconfirmed: [
          'shoulder_pan',
          'shoulder_lift',
          'elbow_flex',
          'wrist_flex',
          'wrist_roll',
          'gripper',
        ],
      });
    });

    it('T2.6d: sau khi chốt bật, bus chỉ nhận gói khẩn và gói đọc lại cho tới resume', async () => {
      const { vbus, dev } = await setup({});
      let stop = false;
      let halted = 0;
      const loop = (async () => {
        while (!stop) {
          try {
            const pos = await dev.readRaw('Present_Position');
            await dev.writeRaw('Goal_Position', pos);
            await dev.setTorque(true);
          } catch (e) {
            if ((e as { code?: string }).code === 'bus.halted') halted++;
            await vbus.clock.sleep(33);
          }
          await new Promise((r) => setTimeout(r, 0)); // nhường macrotask: test không bị treo nếu hỏng
        }
      })();
      await new Promise((r) => setTimeout(r, 20));
      expect(vbus.received.length).toBeGreaterThan(5);
      const mark = vbus.received.length;
      const report = await dev.emergencyTorqueOff();
      await new Promise((r) => setTimeout(r, 30));
      const during = vbus.received.slice(mark);
      expect(during.filter((r) => !isEmergency(r))).toEqual([]);
      expect(halted).toBeGreaterThan(0);
      expect(report.confirmed).toBe(true);
      dev.resume();
      const after = vbus.received.length;
      await new Promise((r) => setTimeout(r, 30));
      stop = true;
      await loop;
      expect(vbus.received.slice(after).some((r) => !isEmergency(r))).toBe(true);
    });

    it('T2.6e: 1.000 lần dừng khẩn ở thời điểm ngẫu nhiên trong teleop → mọi gói đúng khung, 0 byte xen; luôn xác nhận', async () => {
      const { vbus, dev } = await setup({});
      const rng = mulberry32(2026);
      let unconfirmed = 0;
      for (let k = 0; k < 1000; k++) {
        const step = (async () => {
          const pos = await dev.readRaw('Present_Position');
          await dev.writeRaw('Goal_Position', pos);
          await dev.readRaw('Present_Position');
        })().catch((e: unknown) => e);
        const yields = Math.floor(rng() * 30);
        for (let i = 0; i < yields; i++) await Promise.resolve();
        const report = await dev.emergencyTorqueOff();
        if (!report.confirmed) unconfirmed++;
        const r = await step;
        if (r instanceof Error) expect(r).toMatchObject({ code: 'bus.halted' });
        dev.resume();
        for (const s of vbus.servos) s.setRaw('Torque_Enable', 1);
        await vbus.clock.sleep(rng() * 33);
      }
      expect(unconfirmed).toBe(0);
      expect(vbus.garbageBytes).toBe(0);
      expect(vbus.corruptedRequests).toBe(0);
      expect(vbus.received.filter(isBroadcastOff).length).toBe(2000);
      expect(vbus.received.every((r) => r.lost === null)).toBe(true);
    });

    it('hal.estop_unplugged: mất kết nối → sent = false, chưa xác nhận, không ném', async () => {
      const { vbus, dev } = await setup({});
      vbus.unplug();
      expect(await dev.emergencyTorqueOff()).toMatchObject({ sent: false, confirmed: false });
    });
  });
}

describe('Đường khẩn: bốn điểm sửa của mục 3.6', () => {
  beforeAll(() => {
    asyncTransport = false;
  });

  it('estop.overlap: hai lượt chồng nhau dùng chung một lần đọc lại; lượt sau vẫn gửi ngay một gói khẩn', async () => {
    const { vbus, dev } = await setup({});
    const [a, b] = await Promise.all([dev.emergencyTorqueOff(), dev.emergencyTorqueOff()]);
    expect(a).toEqual(b);
    expect(a.confirmed).toBe(true);
    const tsr = vbus.received.filter(
      (r) => r.instruction === SYNC_READ && r.params[0] === TORQUE_ENABLE,
    );
    expect(tsr).toHaveLength(1);
    expect(vbus.received.filter(isBroadcastOff).length).toBe(3);
    expect(vbus.received.filter((r) => r.instruction === READ)).toHaveLength(0);
  });

  it('estop.hung_write: transport treo khi ghi → báo cáo về trong ≤ 300 ms đồng hồ bus, sent = false', async () => {
    const { vbus, dev } = await setup({});
    const t0 = vbus.now();
    // từ giờ mọi lần ghi của transport treo vô hạn
    const tr = (dev as unknown as { groups: { transport: { write: unknown } }[] }).groups[0]!
      .transport;
    tr.write = () => new Promise<void>(() => undefined);
    const report = await dev.emergencyTorqueOff();
    expect(vbus.now() - t0).toBeLessThanOrEqual(300);
    expect(report).toEqual({
      sent: false,
      confirmed: false,
      unconfirmed: [
        'shoulder_pan',
        'shoulder_lift',
        'elbow_flex',
        'wrist_flex',
        'wrist_roll',
        'gripper',
      ],
    });
  });

  it('estop.budget: bus im hẳn → một SYNC_READ rồi đọc theo ID trong hạn; báo cáo ≤ 300 ms đồng hồ bus', async () => {
    const { vbus, dev } = await setup({ faults: [{ kind: 'drop', probability: 1 }] });
    const t0 = vbus.now();
    const report = await dev.emergencyTorqueOff();
    expect(vbus.now() - t0).toBeLessThanOrEqual(300);
    expect(report.sent).toBe(true);
    expect(report.unconfirmed).toHaveLength(6);
    expect(torques(vbus)).toEqual([0, 0, 0, 0, 0, 0]);
    expect(
      vbus.received.filter((r) => r.instruction === SYNC_READ && r.params[0] === TORQUE_ENABLE),
    ).toHaveLength(1);
  });

  it('estop.read_torque: khi chốt bật, readTorque bị từ chối bằng bus.halted; resume thì đọc lại được', async () => {
    const { dev } = await setup({});
    await dev.emergencyTorqueOff();
    await expect(dev.readTorque()).rejects.toMatchObject({ code: 'bus.halted' });
    dev.resume();
    expect(await dev.readTorque()).toBe(false);
  });
});
