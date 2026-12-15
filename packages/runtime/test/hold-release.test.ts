// SPDX-License-Identifier: Apache-2.0
// WP-210 (QC2): hết hạn giữ sau fault, runtime tắt torque follower rồi đọc lại. Không đọc lại được thì không
// được coi là đã tắt; dừng khẩn chen giữa bước tắt và bước đọc lại thì im lặng nhường cho đường khẩn.
// Fault dựng bằng quá nhiệt follower kéo dài (byte lỗi OVERHEAT trên tay giả), hạn giữ mặc định 3000 ms.
import type { ContractError } from '@faibotic/contracts';
import { describe, expect, it } from 'vitest';
import { Runtime, VirtualClock } from '../src/index.ts';
import { MAP, connectArm, harness } from './fakes.ts';

const halted = (): Error => Object.assign(new Error('bus đã chốt'), { code: 'bus.halted' });
const lost = (): Error => Object.assign(new Error('mất cổng'), { code: 'bus.disconnected' });

async function overheatFault() {
  const clock = new VirtualClock();
  const h = harness(clock);
  const rt = new Runtime(h.deps);
  await connectArm(clock, rt, h, 'leader');
  await connectArm(clock, rt, h, 'follower');
  await clock.drive(rt.startTeleop({ map: MAP, fps: 30 }));
  await clock.runFor(500);
  expect((await rt.getArm('follower'))!.torque).toBe(true);
  h.follower.statusBits = { elbow_flex: 4 };
  return { clock, h, rt };
}

const unplugErrors = (errs: readonly { payload: ContractError }[]) =>
  errs.filter((e) => e.payload.detail?.['action'] === 'unplug_power');

describe('WP-210 hết hạn giữ: đọc lại torque', () => {
  it('hold.readback_lost: tắt xong nhưng đọc lại lỗi (mất cổng) → unplug_power, torqueOn unknown, ArmInfo.torque vẫn true', async () => {
    const { clock, h, rt } = await overheatFault();
    const setTorque = h.follower.setTorque.bind(h.follower);
    h.follower.setTorque = async (on) => {
      await setTorque(on);
      if (!on) h.follower.readTorque = () => Promise.reject(lost());
    };
    await clock.runFor(1_500);
    expect(await rt.getState()).toBe('fault');
    await clock.runFor(3_500);
    const bad = unplugErrors(h.events['runtime.error']);
    expect(bad).toHaveLength(1);
    expect(bad[0]!.payload.detail).toMatchObject({
      holdExpired: true,
      torqueOn: 'unknown',
      role: 'follower',
      action: 'unplug_power',
    });
    expect(
      h.events['runtime.error'].some((e) => e.payload.message.includes('đã tắt torque follower')),
    ).toBe(false);
    expect((await rt.getArm('follower'))!.torque).toBe(true);
  });

  it('hold.readback_throws: readTorque ném lỗi bất kỳ → unplug_power, torqueOn unknown, ArmInfo.torque vẫn true', async () => {
    const { clock, h, rt } = await overheatFault();
    await clock.runFor(1_500);
    expect(await rt.getState()).toBe('fault');
    h.follower.readTorque = () =>
      Promise.reject(Object.assign(new Error('đọc lỗi'), { code: 'bus.timeout' }));
    await clock.runFor(3_500);
    const bad = unplugErrors(h.events['runtime.error']);
    expect(bad).toHaveLength(1);
    expect(bad[0]!.payload.detail).toMatchObject({ torqueOn: 'unknown', action: 'unplug_power' });
    expect((await rt.getArm('follower'))!.torque).toBe(true);
  });

  it('hold.estop_between: dừng khẩn chen giữa bước tắt và bước đọc lại → im lặng, không unplug_power, estopped', async () => {
    const { clock, h, rt } = await overheatFault();
    let estop: Promise<void> | null = null;
    const setTorque = h.follower.setTorque.bind(h.follower);
    h.follower.setTorque = async (on) => {
      await setTorque(on);
      if (!on && !estop) estop = rt.estop();
    };
    const readTorque = h.follower.readTorque.bind(h.follower);
    let readsAfterHalt = 0;
    h.follower.readTorque = () => {
      if (h.follower.halted) {
        readsAfterHalt++;
        return Promise.reject(halted());
      }
      return readTorque();
    };
    await clock.runFor(1_500);
    expect(await rt.getState()).toBe('fault');
    const errorsBefore = h.events['runtime.error'].length;
    await clock.runFor(3_500);
    expect(estop).not.toBeNull();
    await clock.drive(estop!);
    expect(readsAfterHalt).toBeGreaterThanOrEqual(1);
    const after = h.events['runtime.error'].slice(errorsBefore);
    expect(unplugErrors(after)).toEqual([]);
    expect(after.map((e) => e.payload.code)).not.toContain('bus.halted');
    expect(after.some((e) => e.payload.detail?.['holdExpired'] === true)).toBe(false);
    expect(await rt.getState()).toBe('estopped');
  });
});
