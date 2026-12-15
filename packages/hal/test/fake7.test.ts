// SPDX-License-Identifier: Apache-2.0
// WP-106, T1.6 (phần HAL): plugin tay giả 7 khớp, hai bus (`fake7_*`) đi hết luồng HAL trên `VirtualFake7`:
// định tuyến theo bus khi ID trùng nhau giữa hai bus, calibrate kiểu LeRobot và huỷ, T1.2 (lỗi giả kết thúc
// trong hạn, retry ≤ 3) trên từng bus, dừng khẩn tắt torque mọi servo trên cả hai bus (kể cả khi một bus treo),
// quá nhiệt theo đúng motor. T2.3 trên tay này chạy qua lớp an toàn của runtime: `runtime/test/fake7.test.ts`.
import type { ArmDevice, ArmPlugin, LeRobotCalibration } from '@faibotic/contracts';
import {
  FAKE7_LAYOUT,
  VirtualFake7,
  type Fake7Bus,
  type FaultRule,
  type VirtualFake7Options,
} from '@faibotic/sim';
import { FakeSerialTransport } from '@faibotic/transport';
import { describe, expect, it } from 'vitest';
import {
  createFake7Plugin,
  FAKE7_HOT_IO_TIMEOUT_MS,
  FAKE7_JOINTS,
  type FeetechArmDevice,
} from '../src/index.ts';

const WRITE = 0x03;
const SYNC_READ = 0x82;
const SYNC_WRITE = 0x83;
const TORQUE_ENABLE = 40;
const GOAL = 42;
const PRESENT_POSITION = 56;
const BUSES = ['base', 'wrist'] as const;

async function setup(o: VirtualFake7Options = {}, role: 'follower' | 'leader' = 'follower') {
  const vf = new VirtualFake7(o);
  const transports: Record<string, FakeSerialTransport> = {};
  for (const b of BUSES) {
    transports[b] = new FakeSerialTransport(vf.buses[b]);
    await transports[b].open({ baudRate: 1_000_000 });
  }
  const plugin: ArmPlugin = createFake7Plugin(role, {
    clock: { now: () => vf.clock.now(), sleep: (ms) => vf.clock.sleep(ms) },
  });
  const dev = (await plugin.connect({ transports })) as unknown as FeetechArmDevice;
  return { vf, transports, plugin, dev };
}

const torques = (vf: VirtualFake7) => vf.servos().map((s) => s.getRaw('Torque_Enable'));
const calRegs = (vf: VirtualFake7) =>
  vf
    .servos()
    .map((s) => [
      s.get('Homing_Offset'),
      s.getRaw('Min_Position_Limit'),
      s.getRaw('Max_Position_Limit'),
    ]);
const isBroadcastOff = (r: { id: number; instruction: number; params: Uint8Array }) =>
  r.id === 0xfe && r.instruction === WRITE && r.params[0] === TORQUE_ENABLE && r.params[1] === 0;
/** ID trong một gói SYNC_WRITE/SYNC_READ. */
function syncIds(r: { instruction: number; params: Uint8Array }): number[] {
  if (r.instruction === SYNC_READ) return [...r.params.slice(2)];
  const len = r.params[1]!;
  const ids: number[] = [];
  for (let i = 2; i < r.params.length; i += len + 1) ids.push(r.params[i]!);
  return ids;
}

/** Calibration đúng của tay giả, joint_6 quay đủ vòng (0–4095) như calibrate ra. */
function expectedCalibration(vf: VirtualFake7): LeRobotCalibration {
  const c = vf.calibration();
  return { ...c, joint_6: { ...c['joint_6']!, range_min: 0, range_max: 4095 } };
}

describe('T1.6 plugin fake7: khai báo, kết nối, định tuyến hai bus', () => {
  it('fake7.layout: 7 khớp trên hai bus, ID trùng giữa hai bus, trùng bố trí của VirtualFake7', () => {
    const p = createFake7Plugin('follower');
    expect(p.type).toBe('fake7_follower');
    expect(createFake7Plugin('leader').capabilities.torqueControl).toBe(false);
    expect(p.joints).toHaveLength(7);
    expect(p.capabilities.buses).toEqual(['base', 'wrist']);
    expect(p.joints.map((j) => ({ name: j.name, bus: j.bus, id: j.motorId }))).toEqual(
      FAKE7_LAYOUT.map((j) => ({ name: j.name, bus: j.bus, id: j.id })),
    );
    expect(FAKE7_JOINTS.map((j) => j.name)).toEqual(FAKE7_LAYOUT.map((j) => j.name));
    expect(p.capabilities.hotIoTimeoutMs).toBe(FAKE7_HOT_IO_TIMEOUT_MS);
  });

  it('fake7.connect: thiếu một bus → hal.motor_missing, không gói nào ra bus còn lại', async () => {
    const vf = new VirtualFake7();
    const t = new FakeSerialTransport(vf.buses.base);
    await t.open({ baudRate: 1_000_000 });
    await expect(
      createFake7Plugin('follower').connect({ transports: { base: t } }),
    ).rejects.toMatchObject({ code: 'hal.motor_missing' });
    expect(vf.buses.base.received).toHaveLength(0);
  });

  it('fake7.routing: applyCalibration, readState, sendAction đi đúng bus theo JointSpec.bus; một SYNC mỗi bus', async () => {
    const { vf, dev } = await setup();
    await dev.applyCalibration(vf.calibration());
    expect(calRegs(vf)).toEqual(
      FAKE7_LAYOUT.map((j) => {
        const c = vf.calibration()[j.name]!;
        return [c.homing_offset, c.range_min, c.range_max];
      }),
    );
    const s0 = await dev.readState();
    expect(Object.keys(s0)).toEqual(FAKE7_LAYOUT.map((j) => `${j.name}.pos`));
    for (const j of FAKE7_LAYOUT) {
      expect(s0[`${j.name}.pos`]).toBeCloseTo(j.name === 'gripper' ? 50 : 0, 0);
    }
    const mark = BUSES.map((b) => vf.buses[b].received.length);
    // mỗi khớp một giá trị khác nhau: lẫn bus (ID trùng) thì servo nhận sai goal
    const action = Object.fromEntries(FAKE7_LAYOUT.map((j, i) => [`${j.name}.pos`, 5 * (i + 1)]));
    await dev.sendAction(action);
    BUSES.forEach((b, k) => {
      const writes = vf.buses[b].received
        .slice(mark[k])
        .filter((r) => r.instruction === SYNC_WRITE && r.params[0] === GOAL);
      expect(writes).toHaveLength(1);
      expect(syncIds(writes[0]!)).toEqual(FAKE7_LAYOUT.filter((j) => j.bus === b).map((j) => j.id));
    });
    FAKE7_LAYOUT.forEach((j, i) => {
      const c = vf.calibration()[j.name]!;
      const goal = vf.servo(j.name).getRaw('Goal_Position');
      const want =
        j.name === 'gripper'
          ? c.range_min + ((5 * (i + 1)) / 100) * (c.range_max - c.range_min)
          : (c.range_min + c.range_max) / 2 + (5 * (i + 1) * 4095) / 360;
      expect(Math.abs(goal - want), j.name).toBeLessThanOrEqual(1);
    });
    // configure() của tay giả rỗng: không gói nào
    const before = BUSES.map((b) => vf.buses[b].received.length);
    await dev.configure();
    expect(BUSES.map((b) => vf.buses[b].received.length)).toEqual(before);
  });
});

describe('T1.6 calibrate kiểu LeRobot trên hai bus', () => {
  async function calibrate(plugin: ArmPlugin, dev: ArmDevice, vf: VirtualFake7) {
    const proc = plugin.calibration;
    await proc.runStep(dev, 'prepare');
    for (const j of FAKE7_LAYOUT) vf.setActual(j.name, vf.center[j.name]!);
    await proc.runStep(dev, 'center');
    let n = 0;
    await proc.runStep(dev, 'range', {
      onRange: () => {
        n++;
        // người dùng quét mọi khớp hết biên cơ khí (setActual chặn ở biên)
        for (const j of FAKE7_LAYOUT) {
          if (n === 2) vf.setActual(j.name, -10_000);
          if (n === 4) vf.setActual(j.name, 10_000);
          if (n === 6) vf.setActual(j.name, vf.center[j.name]!);
        }
        if (n === 8) void proc.stopRecording(dev);
      },
    });
    return proc.finish(dev);
  }

  it('fake7.calibrate: prepare → center → range → finish ra calibration đúng, ghi xuống servo cả hai bus', async () => {
    const { vf, plugin, dev } = await setup({ seed: 3 });
    const c = await calibrate(plugin, dev, vf);
    expect(c).toEqual(expectedCalibration(vf));
    // id trong file theo bus: joint_5 là ID 1 của bus wrist
    expect(c['joint_5']!.id).toBe(1);
    expect(calRegs(vf)).toEqual(
      FAKE7_LAYOUT.map((j) => [
        c[j.name]!.homing_offset,
        c[j.name]!.range_min,
        c[j.name]!.range_max,
      ]),
    );
    expect(await dev.readCalibration()).toEqual({
      ...c,
      ...Object.fromEntries(Object.entries(c).map(([k, v]) => [k, { ...v, drive_mode: 0 }])),
    });
    expect(plugin.calibration.validate(c)).toEqual([]);
    const s = await dev.readState();
    expect(Object.keys(s)).toHaveLength(7);
  });

  it('fake7.calibrate.cancel: huỷ sau bước center → thanh ghi cả hai bus về đúng bản chụp', async () => {
    const { vf, plugin, dev } = await setup({ seed: 5 });
    vf.writeCalibration(vf.calibration());
    const before = calRegs(vf);
    await plugin.calibration.runStep(dev, 'prepare');
    await plugin.calibration.runStep(dev, 'center');
    expect(calRegs(vf)).not.toEqual(before);
    await plugin.calibration.cancel(dev);
    expect(calRegs(vf)).toEqual(before);
  });
});

/** Thời hạn tối đa của một lệnh: (retries + 1) × thời hạn một lần thử (LeRobot: byte × (n + 3) + 50 ms). */
const bound = (replyBytes: number, retries: number) =>
  (retries + 1) * (0.01 * (replyBytes + 3) + 50) + 1e-6;

describe('T1.6 → T1.2 lỗi giả trên từng bus của tay giả', () => {
  const cases: { name: string; rule: Omit<FaultRule, 'id'>; code: string | null }[] = [
    { name: 'drop', rule: { kind: 'drop' }, code: 'bus.timeout' },
    { name: 'checksum', rule: { kind: 'checksum' }, code: 'bus.checksum' },
    { name: 'id_mismatch', rule: { kind: 'id_mismatch' }, code: 'bus.id_mismatch' },
    { name: 'garbage', rule: { kind: 'garbage', amount: 4 }, code: null },
    { name: 'truncate', rule: { kind: 'truncate' }, code: 'bus.garbage' },
    { name: 'delay ngắn', rule: { kind: 'delay', amount: 10 }, code: null },
    { name: 'delay quá hạn', rule: { kind: 'delay', amount: 1e6 }, code: 'bus.timeout' },
  ];
  const counts = { base: 4, wrist: 3 } as const;

  for (const bus of BUSES) {
    for (const c of cases) {
      it(`fake7.fault.${bus}.${c.name}: SYNC_READ hai bus kết thúc trong hạn với ${c.code ?? 'thành công'}; retry ≤ 3`, async () => {
        const faulty: Fake7Bus = bus;
        const { vf, dev } = await setup({
          bus: { [faulty]: { faults: [{ ...c.rule, id: 1 }], chunking: true } },
        });
        const t0 = vf.clock.now();
        const p = dev.readRaw('Present_Position', undefined, 3);
        if (c.code) await expect(p).rejects.toMatchObject({ code: c.code });
        else expect(Object.keys(await p)).toHaveLength(7);
        // cả hai bus: base trước rồi wrist, mỗi bus tối đa 4 lần thử
        const limit = bound(8 * counts.base, 3) + bound(8 * counts.wrist, 3);
        expect(vf.clock.now() - t0).toBeLessThanOrEqual(limit);
        const attempts = vf.buses[faulty].received.filter(
          (r) => r.instruction === SYNC_READ,
        ).length;
        expect(attempts).toBeLessThanOrEqual(4);
        if (c.code) expect(attempts).toBe(4);
        // bus còn lại không bị thử lại
        const other = vf.buses[faulty === 'base' ? 'wrist' : 'base'].received.filter(
          (r) => r.instruction === SYNC_READ,
        ).length;
        expect(other).toBeLessThanOrEqual(1);
      });
    }
  }

  it('fake7.fault.hot: vòng nóng mất gói trên bus wrist → bus.timeout trong hạn nóng, không thử lại', async () => {
    let lose = false;
    const { vf, dev } = await setup({
      bus: { wrist: { dropRequest: (r) => lose && r.instruction === SYNC_READ } },
    });
    await dev.applyCalibration(vf.calibration());
    lose = true;
    const m = vf.buses.wrist.received.length;
    const t0 = vf.clock.now();
    await expect(dev.readState()).rejects.toMatchObject({ code: 'bus.timeout' });
    expect(vf.clock.now() - t0).toBeLessThanOrEqual(2 * FAKE7_HOT_IO_TIMEOUT_MS + 1);
    expect(
      vf.buses.wrist.received.slice(m).filter((r) => r.instruction === SYNC_READ),
    ).toHaveLength(1);
  });

  it('fake7.fault.unplug: rút một bus → bus.disconnected, không thử lại, không treo', async () => {
    const { vf, dev } = await setup();
    await dev.readRaw('Present_Position');
    vf.buses.wrist.unplug();
    const m = vf.buses.base.received.length;
    await expect(dev.readRaw('Present_Position', undefined, 3)).rejects.toMatchObject({
      code: 'bus.disconnected',
    });
    expect(vf.buses.base.received.slice(m)).toHaveLength(1);
  });

  it('fake7.fault.soak: 1.000 chu kỳ đọc + ghi hai bus, 2% mất gói, sai checksum, byte rác, chia đoạn', async () => {
    const faults: FaultRule[] = [
      { kind: 'drop', probability: 0.02 },
      { kind: 'checksum', probability: 0.01 },
      { kind: 'garbage', probability: 0.01 },
      { kind: 'delay', probability: 0.2, amount: 3 },
    ];
    const opt = { faults, chunking: { minPieces: 1, maxPieces: 4 } };
    const { vf, dev } = await setup({ seed: 9, bus: { base: opt, wrist: opt } });
    let ok = 0;
    for (let i = 0; i < 1000; i++) {
      const t0 = vf.clock.now();
      const counts0 = BUSES.map(
        (b) => vf.buses[b].received.filter((r) => r.instruction === SYNC_READ).length,
      );
      try {
        await dev.readRaw('Present_Position', undefined, 2);
        ok++;
      } catch (e) {
        expect((e as { code: string }).code).toMatch(/^bus\./);
      }
      expect(vf.clock.now() - t0).toBeLessThanOrEqual(bound(32, 2) + bound(24, 2));
      BUSES.forEach((b, k) => {
        const n = vf.buses[b].received.filter((r) => r.instruction === SYNC_READ).length;
        expect(n - counts0[k]!).toBeLessThanOrEqual(3);
      });
      await dev.writeRaw(
        'Goal_Position',
        Object.fromEntries(FAKE7_LAYOUT.map((j) => [j.name, 2048 + (i % 100)])),
      );
      await vf.clock.sleep(33);
    }
    expect(ok).toBeGreaterThan(980);
  });
});

describe('T1.6 lớp an toàn trên hai bus', () => {
  async function torqueOn(o: VirtualFake7Options = {}) {
    const s = await setup(o);
    await s.dev.applyCalibration(s.vf.calibration());
    await s.dev.setTorque(true);
    expect(torques(s.vf)).toEqual([1, 1, 1, 1, 1, 1, 1]);
    return s;
  }

  it('fake7.estop: dừng khẩn → gói quảng bá trên cả hai bus, 7 servo tắt torque, có xác nhận; bus chốt tới resume', async () => {
    const { vf, dev } = await torqueOn();
    const t0 = vf.clock.now();
    const report = await dev.emergencyTorqueOff();
    expect(vf.clock.now() - t0).toBeLessThanOrEqual(200);
    expect(report).toEqual({ sent: true, confirmed: true, unconfirmed: [] });
    expect(torques(vf)).toEqual([0, 0, 0, 0, 0, 0, 0]);
    for (const b of BUSES) expect(vf.buses[b].received.some(isBroadcastOff), b).toBe(true);
    const marks = BUSES.map((b) => vf.buses[b].received.length);
    await expect(dev.sendAction({ 'joint_1.pos': 1 })).rejects.toMatchObject({
      code: 'bus.halted',
    });
    await expect(dev.sendAction({ 'joint_5.pos': 1 })).rejects.toMatchObject({
      code: 'bus.halted',
    });
    expect(BUSES.map((b) => vf.buses[b].received.length)).toEqual(marks);
    dev.resume();
    await dev.sendAction({ 'joint_1.pos': 1, 'joint_5.pos': 1 });
  });

  it('fake7.estop.busy: dừng khẩn giữa một SYNC_READ trên bus base, có va gói → cả hai bus tắt torque ≤ 200 ms', async () => {
    const { vf, dev } = await torqueOn({
      bus: { base: { collisions: true }, wrist: { collisions: true } },
    });
    const reading = dev.readRaw('Present_Position').catch((e: unknown) => e);
    for (let i = 0; i < 1000; i++) {
      if (vf.buses.base.received.some((r) => r.instruction === SYNC_READ)) break;
      await Promise.resolve();
    }
    const t0 = vf.clock.now();
    const report = await dev.emergencyTorqueOff();
    expect(vf.clock.now() - t0).toBeLessThanOrEqual(200);
    expect(torques(vf)).toEqual([0, 0, 0, 0, 0, 0, 0]);
    expect(report.confirmed).toBe(true);
    const r = await reading;
    if (r instanceof Error) expect(r).toMatchObject({ code: 'bus.halted' });
  });

  it('fake7.estop.hung: bus wrist nuốt mọi gói → bus base vẫn tắt torque đủ, báo cáo nêu đúng khớp chưa xác nhận', async () => {
    let hung = false;
    const { vf, dev } = await torqueOn({ bus: { wrist: { dropRequest: () => hung } } });
    hung = true;
    const t0 = vf.clock.now();
    const report = await dev.emergencyTorqueOff();
    expect(vf.clock.now() - t0).toBeLessThanOrEqual(1000);
    expect(report.sent).toBe(true);
    expect(report.confirmed).toBe(false);
    expect([...report.unconfirmed].sort()).toEqual(['gripper', 'joint_5', 'joint_6']);
    const base = FAKE7_LAYOUT.filter((j) => j.bus === 'base');
    for (const j of base) expect(vf.servo(j.name).getRaw('Torque_Enable'), j.name).toBe(0);
    // gói quảng bá vẫn ra dây của bus treo (bị nuốt phía servo)
    expect(vf.buses.wrist.received.filter(isBroadcastOff).length).toBeGreaterThanOrEqual(1);
  });

  it('fake7.overheat: quá nhiệt ở ID 1 của bus wrist → lastStatus và diagnose báo joint_5, không báo joint_1 (cùng ID, bus base)', async () => {
    const { vf, dev } = await setup();
    await dev.applyCalibration(vf.calibration());
    vf.buses.wrist.setCondition(1, 'overheat');
    await dev.readState();
    const st = dev.lastStatus();
    expect(st['joint_5']! & 0x04).toBe(0x04);
    expect(st['joint_1']).toBe(0);
    const temps = await dev.readTemperatures();
    expect(Object.keys(temps)).toEqual(FAKE7_LAYOUT.map((j) => j.name));
    const d = await dev.diagnose();
    expect(d.filter((x) => x.level === 'error').map((x) => [x.motor, x.code])).toEqual([
      ['joint_5', 'bus.overheat'],
    ]);
  });

  it('fake7.disconnect: tắt torque mọi servo hai bus rồi đóng cả hai transport', async () => {
    const { vf, dev, transports } = await torqueOn();
    await dev.disconnect();
    expect(torques(vf)).toEqual([0, 0, 0, 0, 0, 0, 0]);
    for (const b of BUSES) {
      await expect(transports[b]!.write(new Uint8Array([0xff]))).rejects.toMatchObject({
        code: 'bus.port_closed',
      });
    }
  });

  it('fake7.present: SYNC_READ Present_Position mỗi bus chỉ hỏi ID của bus đó', async () => {
    const { vf, dev } = await setup();
    await dev.readRaw('Present_Position');
    for (const b of BUSES) {
      const r = vf.buses[b].received.find(
        (x) => x.instruction === SYNC_READ && x.params[0] === PRESENT_POSITION,
      )!;
      expect(syncIds(r)).toEqual(FAKE7_LAYOUT.filter((j) => j.bus === b).map((j) => j.id));
    }
  });
});
