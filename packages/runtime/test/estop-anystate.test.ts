// SPDX-License-Identifier: Apache-2.0
// T2.10b (WP-211, phần runtime): `estop()` từ mọi trạng thái có thể đang giữ lực (`idle` có torque bật, `teleop`,
// `record`, `rollout`, `fault` trong hạn giữ). Trên twin (HAL SO-101 ↔ StsBus ↔ FakeSerialTransport ↔
// VirtualStsBus): gói quảng bá WRITE Torque_Enable = 0 phải tới bus ảo của mọi tay ngay trong lượt gọi, trước
// khi lời gọi nhường vòng sự kiện (kiểm đồng bộ, không `await` nào giữa lúc gọi và lúc kiểm); `Torque_Enable = 0`
// ở mọi servo trong ≤ 200 ms (đồng hồ ảo); phiên kết thúc ở `estopped`.
import type { ArmRole } from '@faibotic/contracts';
import { describe, expect, it } from 'vitest';
import type { Runtime } from '../src/index.ts';
import { createRecordLinkPair, FakeRecorder } from '../src/testing/index.ts';
import {
  BROADCAST,
  MAP,
  TORQUE_ENABLE,
  WRITE,
  connectTwin,
  torques,
  twin,
  type Twin,
} from './twin-rig.ts';

const ROLES: readonly ArmRole[] = ['leader', 'follower'];

const isBroadcastOff = (r: { id: number; instruction: number; params: Uint8Array }) =>
  r.id === BROADCAST &&
  r.instruction === WRITE &&
  r.params[0] === TORQUE_ENABLE &&
  r.params[1] === 0;

/** Gọi `estop()` và kiểm ngay (đồng bộ) gói quảng bá đã tới bus ảo của mọi tay; rồi kiểm ≤ 200 ms. */
async function estopAndCheck(s: Twin, label: string) {
  const marks = Object.fromEntries(ROLES.map((r) => [r, s.rig.arm(r).bus.received.length]));
  const t0 = s.clock.now();
  const p = s.rt.estop();
  // Chưa có `await` nào kể từ lúc gọi: gói phải đã ra transport và tới bus ảo.
  const syncSent = ROLES.map((r) => s.rig.arm(r).bus.received.slice(marks[r]).some(isBroadcastOff));
  expect(
    syncSent,
    `${label}: gói quảng bá tới [leader, follower] trước khi nhường vòng sự kiện`,
  ).toEqual([true, true]);
  await s.clock.runFor(200);
  for (const r of ROLES) {
    expect(torques(s, r), `${label}: Torque_Enable của ${r} sau 200 ms`).toEqual([
      0, 0, 0, 0, 0, 0,
    ]);
  }
  await s.clock.drive(p);
  expect(await s.rt.getState()).toBe('estopped');
  const offAt = s.rig
    .arm('follower')
    .bus.received.filter((r) => r.lost === null && isBroadcastOff(r))
    .map((r) => r.atMs)
    .filter((t) => t >= t0);
  console.info(
    `T2.10b ${label}: gói quảng bá đầu tới bus follower sau ${(offAt[0]! - t0).toFixed(2)} ms`,
  );
}

describe('T2.10b estop() từ mọi trạng thái đang giữ lực (twin)', () => {
  it('T2.10b.idle_torque_on idle, follower đang bật torque', async () => {
    const s = twin();
    await connectTwin(s);
    await s.clock.drive(s.rt.setTorque({ role: 'follower', on: true }));
    expect(torques(s, 'follower')).toEqual([1, 1, 1, 1, 1, 1]);
    expect(await s.rt.getState()).toBe('idle');
    await estopAndCheck(s, 'idle');
  });

  it('T2.10b.teleop đang teleop', async () => {
    const s = twin();
    await connectTwin(s);
    await s.clock.drive(s.rt.startTeleop({ map: MAP, fps: 30 }));
    await s.clock.runFor(1_000);
    await estopAndCheck(s, 'teleop');
  });

  it('T2.10b.record đang ghi: episode bị bỏ (runtime.estop)', async () => {
    const link = createRecordLinkPair();
    const s = twin({ recordLink: link.runtime });
    const recorder = new FakeRecorder({ clock: s.clock, port: link.recorder });
    await connectTwin(s);
    await s.clock.drive(s.rt.startTeleop({ map: MAP, fps: 30 }));
    await s.clock.drive(s.rt.openDataset({ repoId: 'lab/twin', fps: 30, cameras: [] }));
    await s.clock.drive(s.rt.startRecord({ task: 'gắp' }));
    await s.clock.runFor(1_000);
    expect(await s.rt.getState()).toBe('record');
    await estopAndCheck(s, 'record');
    await s.clock.runFor(100);
    expect(recorder.discarded.length).toBe(1);
    recorder.close();
  });

  it('T2.10b.rollout đang rollout', async () => {
    const s = twin();
    await connectTwin(s);
    const rt = s.rt as unknown as Runtime;
    await s.clock.drive(
      rt.startSourceRollout({
        fps: 30,
        source: (obs) => (obs.follower ? { ...obs.follower } : null),
      }),
    );
    await s.clock.runFor(1_000);
    expect(await s.rt.getState()).toBe('rollout');
    await estopAndCheck(s, 'rollout');
  });

  it('T2.10b.fault_hold fault trong hạn giữ (quá nhiệt follower), torque còn bật', async () => {
    const s = twin();
    await connectTwin(s);
    await s.clock.drive(s.rt.startTeleop({ map: MAP, fps: 30 }));
    await s.clock.runFor(1_000);
    s.rig.arm('follower').bus.setCondition(3, 'overheat');
    await s.clock.runFor(1_600);
    expect(await s.rt.getState()).toBe('fault');
    expect(torques(s, 'follower')).toEqual([1, 1, 1, 1, 1, 1]);
    await estopAndCheck(s, 'fault');
  });
});
