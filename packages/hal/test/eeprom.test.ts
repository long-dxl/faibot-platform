// SPDX-License-Identifier: Apache-2.0
// T1.9 (WP-109): mọi lần ghi EEPROM của HAL đi qua `writeEeprom`: torque đang bật thì `hal.torque_on`, không
// ghi gì; Lock ≠ 0 thì mở trước; ghi xong đọc lại. Giá trị còn sau `powerCycle()` ở mọi đường ghi EEPROM.
// `readCalibration` chỉ đọc; `useCalibration` nhận đúng như `is_calibrated` của LeRobot 0.6.1 (fixture Python).
import {
  applyPose,
  applyRegisters,
  scenarioDriver,
  VirtualStsBus,
  type CalibrationScenario,
  type VirtualStsBusOptions,
} from '@faibotic/sim';
import { FakeSerialTransport } from '@faibotic/transport';
import { describe, expect, it } from 'vitest';
import type { LeRobotCalibration } from '@faibotic/contracts';
import scenarioJson from '../../../tools/compat/bus/fixtures/calib-scenario.json';
import expectedCal from '../../../tools/compat/bus/fixtures/calib-lerobot.json';
import configureInit from '../../../tools/compat/bus/fixtures/configure-init.json';
import useCases from '../../../tools/compat/bus/fixtures/use-calibration.json';
import type { FeetechArmDevice } from '../src/index.ts';
import { createSo101Plugin } from '../src/index.ts';

const scenario = scenarioJson as unknown as CalibrationScenario;
const CAL = expectedCal as LeRobotCalibration;
const WRITE = 0x03;
const EEPROM_END = 40;

async function setup(role: 'follower' | 'leader' = 'follower', o: VirtualStsBusOptions = {}) {
  const vbus = new VirtualStsBus(o);
  const t = new FakeSerialTransport(vbus);
  await t.open({ baudRate: 1_000_000 });
  const plugin = createSo101Plugin(role, {
    clock: { now: () => vbus.now(), sleep: (ms) => vbus.clock.sleep(ms) },
  });
  const dev = (await plugin.connect({ transports: { main: t } })) as unknown as FeetechArmDevice;
  return { vbus, dev, plugin };
}

/** Lệnh WRITE tới vùng EEPROM đã gửi: [id, địa chỉ, byte dữ liệu...]. */
const eepromWrites = (vbus: VirtualStsBus) =>
  vbus.received
    .filter((r) => r.instruction === WRITE && r.params[0]! < EEPROM_END)
    .map((r) => [r.id, ...r.params]);

/** Mọi byte EEPROM của mọi servo. */
const eeprom = (vbus: VirtualStsBus) => vbus.servos.map((s) => [...s.mem.subarray(0, EEPROM_END)]);

const regs = (vbus: VirtualStsBus) =>
  vbus.servos.map((s) => [
    s.get('Homing_Offset'),
    s.getRaw('Min_Position_Limit'),
    s.getRaw('Max_Position_Limit'),
  ]);

describe('T1.9 ghi EEPROM giữ được qua tắt nguồn', () => {
  it('t19a.apply: applyCalibration ngay sau cấp nguồn (Lock = 1) → mở Lock trước, còn nguyên sau powerCycle; kết thúc Lock = 0, torque tắt', async () => {
    const { vbus, dev } = await setup();
    vbus.powerCycle();
    expect(vbus.servos.every((s) => s.getRaw('Lock') === 1)).toBe(true);
    await dev.applyCalibration(CAL);
    expect(vbus.servos.map((s) => [s.getRaw('Lock'), s.getRaw('Torque_Enable')])).toEqual(
      vbus.servos.map(() => [0, 0]),
    );
    const before = eeprom(vbus);
    vbus.powerCycle();
    expect(eeprom(vbus)).toEqual(before);
    expect(regs(vbus)).toEqual(
      Object.values(CAL).map((c) => [c.homing_offset, c.range_min, c.range_max]),
    );
  });

  for (const role of ['follower', 'leader'] as const) {
    it(`t19a.configure_${role}: mọi thanh ghi EEPROM configure ghi còn nguyên sau powerCycle`, async () => {
      const { vbus, dev } = await setup(role);
      applyRegisters(vbus, configureInit.servos);
      await dev.configure();
      const before = eeprom(vbus);
      vbus.powerCycle();
      expect(eeprom(vbus)).toEqual(before);
    });
  }

  it('t19a.finish_cancel: calibrate finish rồi một lượt huỷ — cả hai còn nguyên sau powerCycle', async () => {
    const drv = scenarioDriver(scenario);
    const { vbus, dev, plugin } = await setup('follower', { onRequest: drv.onRequest });
    applyPose(vbus, scenario.start);
    const proc = plugin.calibration;
    await proc.runStep(dev, 'prepare');
    await proc.runStep(dev, 'center');
    await proc.runStep(dev, 'range', {
      onRange: () => {
        if (drv.reads() >= scenario.path.length + 1) void proc.stopRecording(dev);
      },
    });
    const cal = await proc.finish(dev);
    expect(cal).toEqual(CAL);
    vbus.powerCycle();
    expect(regs(vbus)).toEqual(
      Object.values(CAL).map((c) => [c.homing_offset, c.range_min, c.range_max]),
    );
    // huỷ một lượt mới (sau cấp nguồn, Lock = 1): bản chụp được ghi lại và còn sau powerCycle
    await proc.runStep(dev, 'prepare');
    await proc.runStep(dev, 'center');
    expect(regs(vbus)).not.toEqual(
      Object.values(CAL).map((c) => [c.homing_offset, c.range_min, c.range_max]),
    );
    await proc.cancel(dev);
    vbus.powerCycle();
    expect(regs(vbus)).toEqual(
      Object.values(CAL).map((c) => [c.homing_offset, c.range_min, c.range_max]),
    );
  });

  it('t19b.torque_on: applyCalibration khi follower đang bật torque → hal.torque_on, 0 lệnh ghi, torque vẫn bật', async () => {
    const { vbus, dev } = await setup();
    await dev.setTorque(true);
    const mark = vbus.received.length;
    await expect(dev.applyCalibration(CAL)).rejects.toMatchObject({ code: 'hal.torque_on' });
    const after = vbus.received.slice(mark);
    expect(after.filter((r) => r.instruction === WRITE || r.instruction === 0x83)).toEqual([]);
    expect(vbus.servos.every((s) => s.getRaw('Torque_Enable') === 1)).toBe(true);
  });

  it('t19d.fault: lỗi giả giữa lúc ghi → mã bus.*, không lệnh EEPROM nào gửi hai lần', async () => {
    // servo 3 không trả lời lệnh WRITE thứ 2 của nó (Lock = 0 là lần 1, Homing_Offset là lần 2)
    const { vbus, dev } = await setup('follower', {
      faults: [{ kind: 'drop', id: 3, instruction: WRITE, nth: [2] }],
    });
    const err = await dev.applyCalibration(CAL).then(
      () => null,
      (e: unknown) => e as { code?: string },
    );
    expect(err?.code).toMatch(/^bus\./);
    const w = eepromWrites(vbus).map((x) => JSON.stringify(x));
    expect(new Set(w).size).toBe(w.length);
  });

  it('t19e.read_pure: readCalibration hai lần không đổi currentCalibration', async () => {
    const { dev } = await setup();
    await dev.applyCalibration(CAL);
    await dev.readCalibration();
    expect(dev.currentCalibration).toEqual(CAL);
    const fresh = await setup();
    await fresh.dev.readCalibration();
    await fresh.dev.readCalibration();
    expect(fresh.dev.currentCalibration).toBeNull();
  });

  it('t19e.use_calibration: useCalibration nhận đúng các trường hợp is_calibrated của Python; không ghi gì', async () => {
    const { vbus, dev } = await setup();
    await dev.applyCalibration(useCases.servo);
    const fresh = await setup();
    // servo của bus mới mang cùng calibration (như kit đã calibrate ở máy khác)
    fresh.vbus.servos.forEach((s, i) => s.mem.set(vbus.servos[i]!.mem.subarray(0, EEPROM_END)));
    const mark = fresh.vbus.received.length;
    for (const c of useCases.cases) {
      const r = await fresh.dev
        .useCalibration(c.calibration as LeRobotCalibration)
        .then(() => true)
        .catch((e: unknown) => {
          expect(e).toMatchObject({ code: 'hal.calibration_mismatch' });
          return false;
        });
      expect(r, c.name).toBe(c.is_calibrated);
    }
    expect(fresh.dev.currentCalibration).toEqual(useCases.servo);
    expect(fresh.vbus.received.slice(mark).filter((r) => r.instruction === WRITE)).toEqual([]);
  });
});
