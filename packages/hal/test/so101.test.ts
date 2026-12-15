// SPDX-License-Identifier: Apache-2.0
// T1.4 (phần ghi), T1.7: plugin SO-101 trên VirtualStsBus. Byte trên dây so với FeetechMotorsBus 0.6.1
// (tools/compat/bus/fixtures/ops.json); luồng calibrate cùng kịch bản với LeRobot Python qua pty ra cùng
// file (calib-lerobot.json); huỷ giữa chừng trả thanh ghi về bản chụp; diagnose ra đúng mã cho từng lỗi giả.
import {
  scenarioDriver,
  applyPose,
  VirtualStsBus,
  type VirtualStsBusOptions,
  type CalibrationScenario,
} from '@faibotic/sim';
import { FakeSerialTransport } from '@faibotic/transport';
import { describe, expect, it } from 'vitest';
import ops from '../../../tools/compat/bus/fixtures/ops.json';
import expected from '../../../tools/compat/bus/fixtures/calib-lerobot.json';
import scenarioJson from '../../../tools/compat/bus/fixtures/calib-scenario.json';
import type { ArmDevice, ArmPlugin, LeRobotCalibration } from '@faibotic/contracts';
import type { FeetechArmDevice } from '../src/index.ts';
import { createSo101Plugin } from '../src/index.ts';

const scenario = scenarioJson as unknown as CalibrationScenario;
const opPackets = (name: string) => ops.ops.find((o) => o.name === name)!.packets;
const CAL = (
  ops.ops.find((o) => o.name === 'write_calibration')!.call as { calibration: LeRobotCalibration }
).calibration;

async function setup(o: VirtualStsBusOptions = {}) {
  const vbus = new VirtualStsBus(o);
  const t = new FakeSerialTransport(vbus);
  await t.open({ baudRate: 1_000_000 });
  const plugin: ArmPlugin = createSo101Plugin('follower', {
    clock: { now: () => vbus.now(), sleep: (ms) => vbus.clock.sleep(ms) },
  });
  const dev = await plugin.connect({ transports: { main: t } });
  const sent = (from = 0) =>
    vbus.wire
      .filter((w) => w.dir === 'host->bus')
      .slice(from)
      .map((w) => w.bytes);
  const mark = () => vbus.wire.filter((w) => w.dir === 'host->bus').length;
  return { vbus, t, plugin, dev, sent, mark };
}

/** Thanh ghi calibration trên bus ảo (đọc thẳng servo ảo, không qua driver). */
function regs(vbus: VirtualStsBus) {
  return vbus.servos.map((s) => [
    s.get('Homing_Offset'),
    s.getRaw('Min_Position_Limit'),
    s.getRaw('Max_Position_Limit'),
  ]);
}

/** Chạy luồng calibrate theo kịch bản; `until` dừng ở bước nào. */
async function calibrate(plugin: ArmPlugin, dev: ArmDevice, reads: number) {
  const proc = plugin.calibration;
  await proc.runStep(dev, 'prepare');
  await proc.runStep(dev, 'center');
  let n = 0;
  await proc.runStep(dev, 'range', {
    onRange: () => {
      if (++n >= reads) void proc.stopRecording(dev);
    },
  });
  return proc.finish(dev);
}

describe('T1.4 write_calibration', () => {
  it('hal.write_calibration: applyCalibration ra đúng byte của write_calibration, readCalibration như read_calibration', async () => {
    const { dev, sent, mark, vbus } = await setup();
    let m = mark();
    await dev.applyCalibration(CAL);
    // lệnh ghi trùng write_calibration; ngoại lệ có khai (WP-109): servo vừa cấp nguồn (Lock = 1) thì ghi
    // Lock = 0 cho từng motor trước
    const writes = sent(m).filter((b) => b[4] === 0x03);
    expect(writes.slice(0, 6).map((b) => [b[2], b[5], b[6]])).toEqual(
      [1, 2, 3, 4, 5, 6].map((id) => [id, 55, 0]),
    );
    expect(writes.slice(6)).toEqual(opPackets('write_calibration'));
    m = mark();
    expect(await dev.readCalibration()).toEqual(CAL);
    expect(sent(m)).toEqual(opPackets('read_calibration'));
    expect(regs(vbus)).toEqual(
      Object.values(CAL).map((c) => [c.homing_offset, c.range_min, c.range_max]),
    );
  });

  it('hal.torque: tắt như disable_torque; bật = soft start rồi enable_torque; servo không giật', async () => {
    const { dev, sent, mark, vbus } = await setup();
    await dev.applyCalibration(CAL);
    let m = mark();
    await dev.setTorque(false);
    expect(sent(m)).toEqual(opPackets('disable_torque'));
    vbus.servos.forEach((s, i) => s.setActual(1500 + 200 * i));
    const before = vbus.servos.map((s) => s.actualPosition);
    m = mark();
    await dev.setTorque(true);
    const pk = sent(m);
    expect(pk[0]![4]).toBe(0x82);
    expect(pk[1]![4]).toBe(0x83);
    expect(pk.slice(2)).toEqual(opPackets('enable_torque'));
    await vbus.clock.sleep(500);
    vbus.servos.forEach((s, i) =>
      expect(Math.abs(s.actualPosition - before[i]!)).toBeLessThanOrEqual(1),
    );
  });

  it('hal.state: readState/sendAction theo đơn vị LeRobot, chưa calibration thì hal.not_calibrated', async () => {
    const { dev, vbus } = await setup();
    await expect(dev.readState()).rejects.toMatchObject({ code: 'hal.not_calibrated' });
    await dev.applyCalibration(CAL);
    await dev.setTorque(true);
    await dev.sendAction({ 'shoulder_pan.pos': 20, 'gripper.pos': 30 });
    await vbus.clock.sleep(1000);
    const st = await dev.readState();
    expect(Object.keys(st)).toEqual([
      'shoulder_pan.pos',
      'shoulder_lift.pos',
      'elbow_flex.pos',
      'wrist_flex.pos',
      'wrist_roll.pos',
      'gripper.pos',
    ]);
    expect(st['shoulder_pan.pos']).toBeCloseTo(20, 0);
    expect(st['gripper.pos']).toBeCloseTo(30, 0);
    await expect(dev.sendAction({ 'nope.pos': 1 })).rejects.toMatchObject({
      code: 'hal.motor_missing',
    });
  });

  it('hal.torque_read: connect không ghi gì lên dây; readTorque đọc đúng trạng thái thật', async () => {
    const vbus = new VirtualStsBus();
    vbus.servos[2]!.setRaw('Torque_Enable', 1);
    const t = new FakeSerialTransport(vbus);
    await t.open({ baudRate: 1_000_000 });
    const dev = await createSo101Plugin('follower', {
      clock: { now: () => vbus.now(), sleep: (ms) => vbus.clock.sleep(ms) },
    }).connect({ transports: { main: t } });
    expect(vbus.wire).toHaveLength(0);
    expect(await dev.readTorque()).toBe(true);
    expect(vbus.servos[2]!.getRaw('Torque_Enable')).toBe(1);
    await dev.setTorque(false);
    expect(await dev.readTorque()).toBe(false);
    await dev.setTorque(true);
    expect(await dev.readTorque()).toBe(true);
    const sent = vbus.wire.filter((w) => w.dir === 'host->bus');
    expect(sent.filter((w) => w.bytes[4] === 0x82 && w.bytes[5] === 40)).toHaveLength(3);
  });

  it('hal.eeprom_no_retry: đường truyền lỗi thì mỗi lệnh ghi EEPROM chỉ gửi đúng 1 lần (num_retry=0)', async () => {
    // servo 1 không bao giờ trả lời WRITE: thanh ghi EEPROM ném bus.timeout sau một lần gửi
    const { dev, sent, mark, vbus } = await setup({
      faults: [{ kind: 'drop', id: 1, instruction: 0x03 }],
    });
    for (const s of vbus.servos) s.setRaw('Lock', 0); // Lock đã mở: chỉ còn lệnh ghi EEPROM
    const fdev = dev as FeetechArmDevice;
    const writesTo = (from: number, addr: number) =>
      sent(from).filter((b) => b[2] === 1 && b[4] === 0x03 && b[5] === addr).length;
    let m = mark();
    await expect(dev.applyCalibration(CAL)).rejects.toMatchObject({ code: 'bus.timeout' });
    expect(writesTo(m, 31)).toBe(1); // Homing_Offset, ghi đầu tiên của write_calibration
    for (const [reg, addr] of [
      ['Homing_Offset', 31],
      ['Min_Position_Limit', 9],
      ['Max_Position_Limit', 11],
      ['Operating_Mode', 33],
    ] as const) {
      m = mark();
      await expect(fdev.writeOne(reg, 'shoulder_pan', 0)).rejects.toMatchObject({
        code: 'bus.timeout',
      });
      expect(writesTo(m, addr)).toBe(1);
    }
    // đối chứng: thanh ghi SRAM (Torque_Enable) vẫn thử lại theo mặc định của bus (1 + 2 lần)
    m = mark();
    await expect(dev.setTorque(false)).rejects.toMatchObject({ code: 'bus.timeout' });
    expect(writesTo(m, 40)).toBe(3);
  });

  it('hal.disconnect: tắt torque trước khi đóng cổng', async () => {
    const { dev, vbus, t } = await setup();
    await dev.setTorque(true);
    await dev.disconnect();
    expect(
      vbus.servos.every((s) => s.getRaw('Torque_Enable') === 0 && s.getRaw('Lock') === 0),
    ).toBe(true);
    await expect(t.read(1, 1)).rejects.toMatchObject({ code: 'bus.port_closed' });
    await dev.disconnect();
  });

  it('hal.disconnect_torque_error: tắt torque lỗi thì vẫn đóng cổng nhưng ném lại lỗi (không nuốt)', async () => {
    // Bus còn chốt dừng khẩn: lệnh tắt torque thường bị từ chối, servo có thể còn giữ lực.
    const a = await setup();
    await a.dev.setTorque(true);
    await a.dev.emergencyTorqueOff();
    await expect(a.dev.disconnect()).rejects.toMatchObject({ code: 'bus.halted' });
    await expect(a.t.read(1, 1)).rejects.toMatchObject({ code: 'bus.port_closed' });
    await a.dev.disconnect(); // gọi lại: không làm gì

    // Rút USB: ném bus.disconnected, cổng vẫn đóng.
    const b = await setup();
    await b.dev.setTorque(true);
    b.vbus.unplug();
    await expect(b.dev.disconnect()).rejects.toMatchObject({ code: 'bus.disconnected' });
    await expect(b.t.read(1, 1)).rejects.toMatchObject({ code: 'bus.port_closed' });
  });
});

describe('T1.7 calibrate', () => {
  const reads = scenario.path.length + 2;

  it('cal.flow: luồng calibrate trên bus ảo ra file trùng LeRobot Python cùng kịch bản; thanh ghi đã ghi', async () => {
    const drv = scenarioDriver(scenario);
    const { plugin, dev, vbus } = await setup({ onRequest: drv.onRequest });
    applyPose(vbus, scenario.start);
    const cal = await calibrate(plugin, dev, reads);
    expect(cal).toEqual(expected);
    expect(regs(vbus)).toEqual(
      Object.values(cal).map((c) => [c.homing_offset, c.range_min, c.range_max]),
    );
    expect(await dev.readCalibration()).toEqual(cal);
    expect((dev as FeetechArmDevice).currentCalibration).toEqual(cal);
  });

  it('cal.range_events: onRange báo min/max/current, không có wrist_roll', async () => {
    const drv = scenarioDriver(scenario);
    const { plugin, dev, vbus } = await setup({ onRequest: drv.onRequest });
    applyPose(vbus, scenario.start);
    await plugin.calibration.runStep(dev, 'prepare');
    await plugin.calibration.runStep(dev, 'center');
    const seen: Record<string, { min: number; max: number; current: number }>[] = [];
    await plugin.calibration.runStep(dev, 'range', {
      onRange: (m) => {
        seen.push({ ...m });
        if (seen.length >= reads) void plugin.calibration.stopRecording(dev);
      },
    });
    expect(Object.keys(seen[0]!)).not.toContain('wrist_roll');
    const last = seen.at(-1)!;
    expect(last['shoulder_pan']!.min).toBe(
      (expected as LeRobotCalibration).shoulder_pan!.range_min,
    );
    expect(last['shoulder_pan']!.max).toBe(
      (expected as LeRobotCalibration).shoulder_pan!.range_max,
    );
  });

  const cancelPoints = [
    'sau prepare',
    'sau đặt giữa',
    'đang ghi biên độ (estop)',
    'lỗi min = max',
    'disconnect',
    'lỗi bus',
  ] as const;
  for (const point of cancelPoints) {
    it(`cal.cancel ${point}: thanh ghi trở về đúng bản chụp`, async () => {
      const drv = scenarioDriver(scenario);
      // 'lỗi bus': ở bước range, bus ảo nuốt mọi SYNC_READ Present_Position → bước range hết hạn
      let rangeFault = false;
      const { plugin, dev, vbus, t } = await setup({
        onRequest: drv.onRequest,
        dropRequest: (r) => rangeFault && r.instruction === 0x82 && r.params[0] === 56,
      });
      await dev.applyCalibration(CAL);
      const snap = regs(vbus);
      applyPose(vbus, scenario.start);
      const proc = plugin.calibration;
      await proc.runStep(dev, 'prepare');
      if (point !== 'sau prepare') await proc.runStep(dev, 'center');
      if (point === 'đang ghi biên độ (estop)') {
        let n = 0;
        const running = proc.runStep(dev, 'range', {
          onRange: () => {
            if (++n === 5) void proc.cancel(dev);
          },
        });
        await running;
      }
      if (point === 'lỗi min = max') {
        await proc.runStep(dev, 'range', { onRange: () => void proc.stopRecording(dev) });
        await expect(proc.finish(dev)).rejects.toMatchObject({ code: 'hal.calibration_invalid' });
      }
      if (point === 'lỗi bus') {
        rangeFault = true;
        await expect(proc.runStep(dev, 'range')).rejects.toMatchObject({ code: 'bus.timeout' });
        rangeFault = false;
      }
      if (point === 'disconnect') {
        // ngắt khi đang ghi biên độ, không gọi cancel trước: disconnect tự huỷ, ghi lại bản chụp
        // rồi mới tắt torque và đóng cổng
        let n = 0;
        const closing: Promise<void>[] = [];
        await proc.runStep(dev, 'range', {
          onRange: () => {
            if (++n === 5) closing.push(dev.disconnect());
          },
        });
        expect(closing).toHaveLength(1);
        await Promise.all(closing);
        const writes = vbus.wire
          .filter((w) => w.dir === 'host->bus' && w.bytes[4] === 0x03)
          .map((w) => w.bytes[5]);
        const lastCal = Math.max(
          writes.lastIndexOf(31),
          writes.lastIndexOf(9),
          writes.lastIndexOf(11),
        );
        expect(writes.indexOf(40, lastCal)).toBeGreaterThan(lastCal); // Torque_Enable 0 sau bản chụp
        expect(vbus.servos.every((s) => s.getRaw('Torque_Enable') === 0)).toBe(true);
        await expect(t.read(1, 1)).rejects.toMatchObject({ code: 'bus.port_closed' });
      } else {
        if (point !== 'sau prepare') expect(regs(vbus)).not.toEqual(snap);
        await proc.cancel(dev);
      }
      expect(regs(vbus)).toEqual(snap);
      await proc.cancel(dev); // idempotent
      expect(regs(vbus)).toEqual(snap);
    });
  }

  it('cal.order: sai thứ tự bước ra hal.calibration_invalid', async () => {
    const { plugin, dev } = await setup();
    await expect(plugin.calibration.runStep(dev, 'center')).rejects.toMatchObject({
      code: 'hal.calibration_invalid',
    });
    await expect(plugin.calibration.finish(dev)).rejects.toMatchObject({
      code: 'hal.calibration_invalid',
    });
  });
});

describe('T1.7 diagnose', () => {
  it('diag.ok: mọi khớp ok, có điện áp, nhiệt', async () => {
    const { dev } = await setup();
    const d = await dev.diagnose();
    expect(d).toHaveLength(6);
    expect(
      d.every(
        (x) => x.level === 'ok' && x.values?.['voltage'] === 12 && x.values['temperature'] === 30,
      ),
    ).toBe(true);
  });

  for (const [cond, code] of [
    ['low_voltage', 'bus.low_voltage'],
    ['overheat', 'bus.overheat'],
    ['stall', 'bus.stall'],
  ] as const) {
    it(`diag.${cond}: ra ${code}`, async () => {
      const { dev, vbus } = await setup();
      vbus.setCondition(3, cond);
      const d = await dev.diagnose();
      expect(d[2]).toMatchObject({ motor: 'elbow_flex', level: 'error', code });
      expect(d.filter((x) => x.level !== 'ok')).toHaveLength(1);
    });
  }

  it('diag.wrong_id: servo mang ID khác ra hal.motor_missing; trả lời bằng ID khác ra bus.id_mismatch', async () => {
    const a = await setup({ ids: [1, 2, 13, 4, 5, 6] });
    expect((await a.dev.diagnose())[2]).toMatchObject({
      motor: 'elbow_flex',
      code: 'hal.motor_missing',
    });
    const b = await setup({ faults: [{ kind: 'id_mismatch', id: 4 }] });
    expect((await b.dev.diagnose())[3]).toMatchObject({
      motor: 'wrist_flex',
      code: 'bus.id_mismatch',
    });
  });

  it('diag.disconnected: rút USB ra một mục bus.disconnected', async () => {
    const { dev, vbus } = await setup();
    vbus.unplug();
    expect(await dev.diagnose()).toEqual([
      { motor: null, level: 'error', code: 'bus.disconnected' },
    ]);
  });
});
