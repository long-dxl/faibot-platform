// SPDX-License-Identifier: Apache-2.0
// Bộ dựng test trên twin: VirtualRig/VirtualArm của @faibotic/sim qua đường thật runtime ↔ HAL SO-101 ↔
// StsBus ↔ FakeSerialTransport ↔ VirtualStsBus, đồng hồ ảo chung.
import type { ArmRole, RuntimeEvents } from '@faibotic/contracts';
import { VirtualClock, type RuntimeRecordPort } from '../src/index.ts';
import {
  VirtualRig,
  createControlRuntime,
  type ControlApi,
  type VbusRequest,
  type VirtualStsBusOptions,
} from '../src/worker/index.ts';
import { rng } from './fakes.ts';

export const SYNC_READ = 0x82;
export const SYNC_WRITE = 0x83;
export const WRITE = 0x03;
export const READ = 0x02;
export const BROADCAST = 0xfe;
export const GOAL = 42;
export const TORQUE_ENABLE = 40;
export const PRESENT_POSITION = 56;
export const P = 1000 / 30;

export const MOTORS = [
  'shoulder_pan',
  'shoulder_lift',
  'elbow_flex',
  'wrist_flex',
  'wrist_roll',
  'gripper',
] as const;

export const MAP = {
  leaderType: 'so101_leader',
  followerType: 'so101_follower',
  rules: MOTORS.map((m) => ({ leader: m, follower: m, scale: 1, offset: 0 })),
};

export type Log = { [K in keyof RuntimeEvents]: { t: number; payload: RuntimeEvents[K] }[] };

export interface GoalWrite {
  readonly t: number;
  readonly id: number;
  readonly goal: number;
}

export interface TwinOptions {
  readonly seed?: number;
  /** Trễ timer kiểu worker (0–2 ms, 1% muộn 4 ms). */
  readonly jitter?: boolean;
  /** Tuỳ chọn bus ảo theo vai trò (lỗi giả, va gói, nuốt gói). */
  readonly bus?: Partial<
    Record<ArmRole, Omit<VirtualStsBusOptions, 'ids' | 'clock' | 'servo' | 'onRequest'>>
  >;
  /** Gọi với mỗi gói lệnh bus ảo nhận. */
  readonly onRequest?: (role: ArmRole, req: VbusRequest) => void;
  /** Cổng ghi tới recorder (C5 record). */
  readonly recordLink?: RuntimeRecordPort;
}

/** Dựng runtime của control.worker trên VirtualRig; tay đã calibrate sẵn trên servo (`twin`). */
export function twin(o: TwinOptions = {}) {
  const r = rng(o.seed ?? 7);
  const clock = new VirtualClock(
    o.jitter ? { timerLatency: () => (r() < 0.01 ? 4 : r() * 2) } : {},
  );
  const goals: GoalWrite[] = [];
  const onReq = (role: ArmRole) => (req: VbusRequest) => {
    o.onRequest?.(role, req);
    if (role !== 'follower' || req.instruction !== SYNC_WRITE || req.params[0] !== GOAL) return;
    const p = req.params;
    const len = p[1]!;
    for (let i = 2; i + len < p.length + 1; i += len + 1) {
      const raw = p[i + 1]! | (p[i + 2]! << 8);
      goals.push({ t: req.atMs, id: p[i]!, goal: raw & 0x8000 ? -(raw & 0x7fff) : raw });
    }
  };
  const rig = new VirtualRig({
    clock: {
      now: () => clock.now(),
      sleep: (ms) => clock.sleepUntil(clock.now() + Math.max(0, ms)),
    },
    seed: o.seed ?? 1,
    arms: {
      leader: { calibration: 'twin', bus: o.bus?.leader ?? {}, onRequest: onReq('leader') },
      follower: { calibration: 'twin', bus: o.bus?.follower ?? {}, onRequest: onReq('follower') },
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
  const rt: ControlApi = createControlRuntime({
    clock,
    rig,
    ...(o.recordLink ? { recordLink: o.recordLink } : {}),
    emit: (e, payload) =>
      (events[e] as { t: number; payload: unknown }[]).push({ t: clock.now(), payload }),
  });
  const req = (role: ArmRole) => ({
    role,
    type: `so101_${role}`,
    buses: { main: { kind: 'fake' as const } },
  });
  const states = () => events['runtime.state'].map((e) => e.payload.state);
  return { clock, rig, rt, events, goals, req, states };
}

export type Twin = ReturnType<typeof twin>;

/** Kết nối hai tay, dùng calibration đang có trên servo (UI chọn "dùng bản trên servo"). */
export async function connectTwin(s: Twin): Promise<void> {
  for (const role of ['leader', 'follower'] as const) {
    await s.clock.drive(s.rt.connect(s.req(role)));
    const c = await s.clock.drive(s.rt.readCalibration(role));
    await s.clock.drive(s.rt.useCalibration({ role, calibration: c }));
  }
}

/** Torque_Enable của mọi servo ảo của một tay. */
export function torques(s: Twin, role: ArmRole): number[] {
  return s.rig.arm(role).bus.servos.map((x) => x.getRaw('Torque_Enable'));
}

/**
 * T2.3 trên thanh ghi: mọi Goal_Position ghi xuống follower nằm trong [Min, Max]_Position_Limit; bước ≤
 * giới hạn (khớp thân: 5° ≈ 57 bước + 1 do int(); gripper: 5% dải + 1).
 */
export function checkGoals(s: Twin): { out: number; over: number; maxStep: number } {
  const cal = s.rig.arm('follower').calibration();
  const byId = new Map(Object.values(cal).map((c) => [c.id, c]));
  const last = new Map<number, number>();
  let out = 0;
  let over = 0;
  let maxStep = 0;
  for (const g of s.goals) {
    const c = byId.get(g.id)!;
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
