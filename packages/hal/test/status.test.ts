// SPDX-License-Identifier: Apache-2.0
// WP-210a (PLAN 3.7 điểm 2, 3.8): `ArmDevice.lastStatus()` đưa byte lỗi của gói trả lời `SYNC_READ` trong
// `readState` lên theo tên motor, không thêm gói nào; `readTemperatures()` là đúng một `SYNC_READ`
// `Present_Temperature`. Chạy trên VirtualStsBus qua đường HAL thật (FakeSerialTransport → StsBus).
import { FEETECH_ERROR_BIT, FEETECH_INSTRUCTION, STS3215_CONTROL_TABLE } from '@faibotic/contracts';
import { VirtualStsBus, type VirtualStsBusOptions } from '@faibotic/sim';
import { FakeSerialTransport } from '@faibotic/transport';
import { describe, expect, it } from 'vitest';
import expectedCal from '../../../tools/compat/bus/fixtures/calib-lerobot.json';
import { createSo101Plugin, SO101_JOINTS } from '../src/index.ts';

const SYNC_READ = FEETECH_INSTRUCTION.SYNC_READ;
const TEMP = STS3215_CONTROL_TABLE.Present_Temperature.address;
const POS = STS3215_CONTROL_TABLE.Present_Position.address;

async function setup(o: VirtualStsBusOptions = {}) {
  const vbus = new VirtualStsBus(o);
  const t = new FakeSerialTransport(vbus);
  await t.open({ baudRate: 1_000_000 });
  const plugin = createSo101Plugin('follower', {
    clock: { now: () => vbus.now(), sleep: (ms) => vbus.clock.sleep(ms) },
  });
  const dev = await plugin.connect({ transports: { main: t } });
  return { vbus, dev };
}

const zeros = Object.fromEntries(SO101_JOINTS.map((m) => [m, 0]));

describe('WP-210a lastStatus: byte lỗi từ gói SYNC_READ của readState', () => {
  it('status.none: chưa có gói nào thì mọi motor 0, đủ tên khớp theo thứ tự', async () => {
    const { dev } = await setup();
    const s = dev.lastStatus();
    expect(Object.keys(s)).toEqual([...SO101_JOINTS]);
    expect(s).toEqual(zeros);
  });

  it('status.overheat: readState vẫn thành công, lastStatus có bit OVERHEAT ở đúng motor, không thêm gói', async () => {
    const { dev, vbus } = await setup();
    await dev.applyCalibration(expectedCal);
    vbus.setCondition(3, 'overheat');
    const before = vbus.received.length;
    await dev.readState();
    expect(vbus.received.length - before).toBe(1);
    expect(vbus.received[before]).toMatchObject({ instruction: SYNC_READ });
    const mark = vbus.received.length;
    const s = dev.lastStatus();
    expect(vbus.received.length).toBe(mark);
    expect(s).toEqual({ ...zeros, elbow_flex: FEETECH_ERROR_BIT.OVERHEAT });

    vbus.setCondition(1, 'low_voltage');
    vbus.setCondition(3, 'overheat', false);
    await dev.readState();
    expect(dev.lastStatus()).toEqual({ ...zeros, shoulder_pan: FEETECH_ERROR_BIT.VOLTAGE });
  });

  it('status.lost: tick mất gói không xoá, không đổi byte lỗi đã có', async () => {
    let drop = false;
    const { dev, vbus } = await setup({
      dropRequest: (r) => drop && r.instruction === SYNC_READ && r.params[0] === POS,
    });
    await dev.applyCalibration(expectedCal);
    vbus.setCondition(5, 'overheat');
    await dev.readState();
    drop = true;
    vbus.setCondition(5, 'overheat', false);
    await expect(dev.readState()).rejects.toMatchObject({ code: 'bus.timeout' });
    expect(dev.lastStatus()).toEqual({ ...zeros, wrist_roll: FEETECH_ERROR_BIT.OVERHEAT });
    drop = false;
    await dev.readState();
    expect(dev.lastStatus()).toEqual(zeros);
  });

  it('status.copy: kết quả là bản chụp, sửa không ảnh hưởng lần gọi sau', async () => {
    const { dev, vbus } = await setup();
    await dev.applyCalibration(expectedCal);
    vbus.setCondition(2, 'overheat');
    await dev.readState();
    const s = dev.lastStatus() as Record<string, number>;
    s['shoulder_lift'] = 0;
    expect(dev.lastStatus()['shoulder_lift']).toBe(FEETECH_ERROR_BIT.OVERHEAT);
  });
});

describe('WP-210a readTemperatures: một SYNC_READ Present_Temperature', () => {
  it('temp.read: °C theo tên motor, đúng một gói SYNC_READ địa chỉ 63, không cần calibration', async () => {
    const { dev, vbus } = await setup();
    vbus.servos[1]!.setSensors({ temperature: 62 });
    const before = vbus.received.length;
    const t = await dev.readTemperatures();
    const sent = vbus.received.slice(before);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.instruction).toBe(SYNC_READ);
    expect(sent[0]!.params[0]).toBe(TEMP);
    expect(Object.keys(t)).toEqual([...SO101_JOINTS]);
    expect(t).toEqual({
      ...Object.fromEntries(SO101_JOINTS.map((m) => [m, 30])),
      shoulder_lift: 62,
    });
  });

  it('temp.overheat: bit OVERHEAT trong gói trả lời không làm hỏng lần đọc; lastStatus cập nhật theo', async () => {
    const { dev, vbus } = await setup();
    vbus.setCondition(6, 'overheat');
    const t = await dev.readTemperatures();
    expect(t['gripper']).toBe(80);
    expect(dev.lastStatus()).toEqual({ ...zeros, gripper: FEETECH_ERROR_BIT.OVERHEAT });
  });

  it('temp.disconnected: rút USB thì ném bus.disconnected', async () => {
    const { dev, vbus } = await setup();
    vbus.unplug();
    await expect(dev.readTemperatures()).rejects.toMatchObject({ code: 'bus.disconnected' });
  });
});

describe('WP-210 setTorque(false) khi servo báo lỗi', () => {
  it('torque_off.status_bit: servo giữa quá nhiệt không chặn việc nhả torque các motor sau, không ném', async () => {
    const { dev, vbus } = await setup();
    await dev.applyCalibration(expectedCal);
    await dev.setTorque(true);
    expect(vbus.servos.map((s) => s.getRaw('Torque_Enable'))).toEqual([1, 1, 1, 1, 1, 1]);
    vbus.setCondition(3, 'overheat');
    await dev.setTorque(false);
    expect(vbus.servos.map((s) => s.getRaw('Torque_Enable'))).toEqual([0, 0, 0, 0, 0, 0]);
    expect(vbus.servos.map((s) => s.getRaw('Lock'))).toEqual([0, 0, 0, 0, 0, 0]);
  });

  it('torque_off.port_lost: mất cổng thì ném bus.disconnected ngay, không thử các motor còn lại', async () => {
    const { dev, vbus } = await setup();
    await dev.setTorque(true);
    const t = vbus.servos.map((x) => x.getRaw('Torque_Enable'));
    expect(t).toEqual([1, 1, 1, 1, 1, 1]);
    const wireBefore = vbus.wire.length;
    vbus.unplug();
    const t0 = vbus.now();
    await expect(dev.setTorque(false)).rejects.toMatchObject({ code: 'bus.disconnected' });
    // Không chờ hạn trả lời của từng motor (6 motor × 2 thanh ghi × 3 lần × 50 ms nếu đi hết).
    expect(vbus.now() - t0).toBeLessThan(5);
    expect(vbus.wire.length).toBe(wireBefore);
  });

  it('torque_off.timeout: một motor không trả lời thì vẫn nhả các motor còn lại rồi ném lỗi đầu tiên', async () => {
    const { dev, vbus } = await setup({
      dropRequest: (r) => r.id === 2 && r.instruction === FEETECH_INSTRUCTION.WRITE,
    });
    for (const s of vbus.servos) s.setRaw('Torque_Enable', 1);
    await expect(dev.setTorque(false)).rejects.toMatchObject({ code: 'bus.timeout' });
    expect(vbus.servos.map((s) => s.getRaw('Torque_Enable'))).toEqual([0, 1, 0, 0, 0, 0]);
  });
});
