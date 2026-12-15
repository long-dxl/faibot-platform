// SPDX-License-Identifier: Apache-2.0
// ML.3 (phần bus): `emergencyStopVelocity` là cố gắng thêm sau dừng khẩn: một SYNC_WRITE Goal_Velocity = 0 đi qua
// chốt, luôn sau gói tắt torque quảng bá (gọi khi lượt khẩn đang chạy thì chờ lượt đó), không chạm thanh ghi khác.
import { VirtualStsBus } from '@faibotic/sim';
import { FakeSerialTransport } from '@faibotic/transport';
import { describe, expect, it } from 'vitest';
import { StsBus } from '../src/index.ts';

const WRITE = 0x03;
const SYNC_WRITE = 0x83;
const TORQUE_ENABLE = 40;
const GOAL_VELOCITY = 46;

async function setup() {
  const vbus = new VirtualStsBus({ ids: [1, 2, 8, 9, 10] });
  for (const s of vbus.servos) {
    s.setRaw('Torque_Enable', 1);
    s.set('Goal_Velocity', 500);
  }
  const t = new FakeSerialTransport(vbus);
  await t.open({ baudRate: 1_000_000 });
  const bus = new StsBus(t, { now: () => vbus.now(), sleep: (ms) => vbus.clock.sleep(ms) });
  return { vbus, bus };
}

const isBroadcastOff = (r: { id: number; instruction: number; params: Uint8Array }) =>
  r.id === 0xfe && r.instruction === WRITE && r.params[0] === TORQUE_ENABLE && r.params[1] === 0;
const isVelZero = (r: { instruction: number; params: Uint8Array }) =>
  r.instruction === SYNC_WRITE && r.params[0] === GOAL_VELOCITY;

describe('ML.3 bus: Goal_Velocity = 0 sau dừng khẩn', () => {
  it('ml3.bus_vel_after: gọi ngay khi lượt khẩn còn chạy → chờ lượt đó, gói vận tốc ra sau mọi gói tắt torque', async () => {
    const { vbus, bus } = await setup();
    const estop = bus.emergencyTorqueOff([1, 2, 8, 9, 10]);
    const vel = bus.emergencyStopVelocity([8, 9, 10]);
    const report = await estop;
    expect(report.stillOn).toEqual([]);
    expect(await vel).toBe(true);
    const rec = vbus.received;
    const lastOff = rec.map(isBroadcastOff).lastIndexOf(true);
    const v = rec.findIndex(isVelZero);
    expect(lastOff).toBeGreaterThanOrEqual(0);
    expect(v).toBeGreaterThan(lastOff);
    // đúng ba bánh, giá trị 0, bus vẫn chốt
    expect([8, 9, 10].map((id) => vbus.servo(id)!.get('Goal_Velocity'))).toEqual([0, 0, 0]);
    expect([1, 2].map((id) => vbus.servo(id)!.get('Goal_Velocity'))).toEqual([500, 500]);
    expect(bus.isHalted).toBe(true);
    await expect(bus.read('Torque_Enable', 1)).rejects.toMatchObject({ code: 'bus.halted' });
  });

  it('ml3.bus_vel_args: danh sách rỗng, ID trùng hay ngoài biên → false, không gói nào; transport lỗi → false, không ném', async () => {
    const { vbus, bus } = await setup();
    await bus.emergencyTorqueOff([1, 2, 8, 9, 10]);
    const before = vbus.received.length;
    expect(await bus.emergencyStopVelocity([])).toBe(false);
    expect(await bus.emergencyStopVelocity([8, 8])).toBe(false);
    expect(await bus.emergencyStopVelocity([300])).toBe(false);
    expect(vbus.received.length).toBe(before);
    vbus.unplug();
    expect(await bus.emergencyStopVelocity([8])).toBe(false);
  });
});
