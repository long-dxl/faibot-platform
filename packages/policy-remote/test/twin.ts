// SPDX-License-Identifier: Apache-2.0
// Twin cho test rollout qua bridge: runtime của control.worker (`@faibotic/runtime/worker`) trên VirtualRig ↔
// VirtualStsBus ↔ StsBus ↔ HAL SO-101, đồng hồ ảo. Dùng runtime như một gói bên ngoài, qua điểm vào công khai.
// Ghi mọi Goal_Position ghi xuống follower để kiểm biên và giới hạn bước trên thanh ghi (T2.3).
import type { ArmRole, RuntimeEvents } from '@faibotic/contracts';
import { VirtualClock } from '@faibotic/runtime';
import { VirtualRig, createControlRuntime, type VbusRequest } from '@faibotic/runtime/worker';

const SYNC_WRITE = 0x83;
const GOAL = 42;
/** Chu kỳ 30 Hz (ms). */
export const P = 1000 / 30;

export type Log = { [K in keyof RuntimeEvents]: { t: number; payload: RuntimeEvents[K] }[] };

export interface GoalWrite {
  readonly t: number;
  readonly id: number;
  readonly goal: number;
}

/** Dựng runtime trên VirtualRig; tay đã calibrate sẵn trên servo. */
export function twin(seed: number) {
  const clock = new VirtualClock();
  const goals: GoalWrite[] = [];
  const onReq = (role: ArmRole) => (req: VbusRequest) => {
    if (role !== 'follower' || req.instruction !== SYNC_WRITE || req.params[0] !== GOAL) return;
    const p = req.params;
    const len = p[1] ?? 0;
    for (let i = 2; i + len < p.length + 1; i += len + 1) {
      const raw = (p[i + 1] ?? 0) | ((p[i + 2] ?? 0) << 8);
      goals.push({ t: req.atMs, id: p[i] ?? -1, goal: raw & 0x8000 ? -(raw & 0x7fff) : raw });
    }
  };
  const rig = new VirtualRig({
    clock: {
      now: () => clock.now(),
      sleep: (ms) => clock.sleepUntil(clock.now() + Math.max(0, ms)),
    },
    seed,
    arms: {
      leader: { calibration: 'twin', bus: {}, onRequest: onReq('leader') },
      follower: { calibration: 'twin', bus: {}, onRequest: onReq('follower') },
    },
  });
  const events: Log = {
    'runtime.state': [],
    'runtime.tick': [],
    'runtime.joints': [],
    'runtime.error': [],
    'runtime.calibration.range': [],
    'runtime.record': [],
    'runtime.servo': [],
  };
  const rt = createControlRuntime({
    clock,
    rig,
    emit: (e, payload) =>
      (events[e] as { t: number; payload: unknown }[]).push({ t: clock.now(), payload }),
  });
  const req = (role: ArmRole) => ({
    role,
    type: `so101_${role}`,
    buses: { main: { kind: 'fake' as const } },
  });
  return { clock, rig, rt, events, goals, req };
}

export type Twin = ReturnType<typeof twin>;

/** Kết nối hai tay, dùng calibration đang có trên servo. */
export async function connectTwin(s: Twin): Promise<void> {
  for (const role of ['leader', 'follower'] as const) {
    await s.clock.drive(s.rt.connect(s.req(role)));
    const c = await s.clock.drive(s.rt.readCalibration(role));
    await s.clock.drive(s.rt.useCalibration({ role, calibration: c }));
  }
}

/**
 * Mọi Goal_Position ghi xuống follower nằm trong [Min, Max]_Position_Limit; bước ≤ giới hạn (khớp thân: 5° ≈
 * 57 bước + 1 do int(); gripper: 5% dải + 1).
 */
export function checkGoals(s: Twin): { out: number; over: number; maxStep: number } {
  const cal = s.rig.arm('follower').calibration();
  const byId = new Map(Object.values(cal).map((c) => [c.id, c]));
  const last = new Map<number, number>();
  let out = 0;
  let over = 0;
  let maxStep = 0;
  for (const g of s.goals) {
    const c = byId.get(g.id);
    if (c === undefined) {
      out++;
      continue;
    }
    if (g.goal < c.range_min || g.goal > c.range_max) out++;
    const prev = last.get(g.id);
    if (prev !== undefined) {
      const st = Math.abs(g.goal - prev);
      maxStep = Math.max(maxStep, st);
      const lim =
        g.id === 6
          ? Math.ceil((5 * (c.range_max - c.range_min)) / 100) + 1
          : Math.ceil((5 * 4095) / 360) + 1;
      if (st > lim) over++;
    }
    last.set(g.id, g.goal);
  }
  return { out, over, maxStep };
}
