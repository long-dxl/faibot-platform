// SPDX-License-Identifier: Apache-2.0
// T2.7: lệnh twin (twinSetJoints, twinPlay) của SimControlApi qua đường thật runtime ↔ HAL ↔ StsBus ↔ bus ảo.
import type { ArmRole, RuntimeEvents, SerialPeer } from '@faibotic/contracts';
import { VirtualStsBus } from '@faibotic/sim';
import type { WebSerialPortLike } from '@faibotic/transport';
import { describe, expect, it } from 'vitest';
import { PerformanceClock, VirtualClock, percentile } from '../src/index.ts';
import { BasicRig, createControlRuntime } from '../src/worker/index.ts';
import { rng } from './fakes.ts';

const SYNC_WRITE = 0x83;
const GOAL = 42;
const MOTORS = [
  'shoulder_pan',
  'shoulder_lift',
  'elbow_flex',
  'wrist_flex',
  'wrist_roll',
  'gripper',
];
const MAP = {
  leaderType: 'so101_leader',
  followerType: 'so101_follower',
  rules: MOTORS.map((m) => ({ leader: m, follower: m, scale: 1, offset: 0 })),
};

type Log = { [K in keyof RuntimeEvents]: { t: number; payload: RuntimeEvents[K] }[] };
const emptyLog = (): Log => ({
  'runtime.state': [],
  'runtime.tick': [],
  'runtime.joints': [],
  'runtime.error': [],
  'runtime.calibration.range': [],
  'runtime.record': [],
  'runtime.servo': [],
});

function sim(jitter = false) {
  const r = rng(3);
  const clock = new VirtualClock(jitter ? { timerLatency: () => (r() < 0.01 ? 4 : r() * 2) } : {});
  const goals: { t: number; id: number; goal: number }[] = [];
  const rig = new BasicRig({
    clock: { now: () => clock.now(), sleep: (ms) => clock.sleepUntil(clock.now() + ms) },
    onRequest: (role, instr, params, atMs) => {
      if (role !== 'follower' || instr !== SYNC_WRITE || params[0] !== GOAL) return;
      const len = params[1]!;
      for (let i = 2; i + len < params.length + 1; i += len + 1) {
        const raw = params[i + 1]! | (params[i + 2]! << 8);
        goals.push({ t: atMs, id: params[i]!, goal: raw & 0x8000 ? -(raw & 0x7fff) : raw });
      }
    },
  });
  const events = emptyLog();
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

async function teleop(s: ReturnType<typeof sim>) {
  for (const role of ['leader', 'follower'] as const) {
    await s.clock.drive(s.rt.connect(s.req(role)));
    await s.clock.drive(s.rt.simPresetCalibration(role));
  }
  await s.clock.drive(s.rt.setTorque({ role: 'follower', on: true }));
  // leader đứng yên: đặt clip hold trước khi teleop để autoMotion không chạy quỹ đạo
  await s.clock.drive(s.rt.twinPlay({ role: 'leader', clip: { kind: 'hold' } }));
  await s.clock.drive(s.rt.startTeleop({ map: MAP, fps: 30 }));
}

/** Mọi goal ghi xuống follower trong biên thanh ghi và bước ≤ giới hạn 5 đơn vị (T2.3). */
function checkGoals(s: ReturnType<typeof sim>) {
  const cal = s.rig.arm('follower').calibration();
  const byId = new Map(Object.values(cal).map((c) => [c.id, c]));
  const last = new Map<number, number>();
  let bad = 0;
  for (const g of s.goals) {
    const c = byId.get(g.id)!;
    const lim =
      g.id === 6
        ? Math.ceil((5 * (c.range_max - c.range_min)) / 100) + 1
        : Math.ceil((5 * 4095) / 360) + 1;
    const prev = last.get(g.id);
    if (g.goal < c.range_min || g.goal > c.range_max) bad++;
    if (prev !== undefined && Math.abs(g.goal - prev) > lim) bad++;
    last.set(g.id, g.goal);
  }
  return bad;
}

const lastJoints = (s: ReturnType<typeof sim>, role: ArmRole) =>
  s.events['runtime.joints'].filter((e) => e.payload.role === role).at(-1)!.payload.values;

describe('T2.7 twin', () => {
  it('T2.7a twinSetJoints trên leader lúc teleop: follower tới đích, mọi lệnh trong biên và giới hạn bước', async () => {
    const s = sim();
    await teleop(s);
    await s.clock.runFor(500);
    await s.clock.drive(
      s.rt.twinSetJoints({
        role: 'leader',
        joints: { shoulder_pan: 0.8, elbow_flex: -0.6, wrist_flex: 0.5 },
      }),
    );
    await s.clock.runFor(3_000);
    const lead = lastJoints(s, 'leader');
    const fol = lastJoints(s, 'follower');
    expect(lead['shoulder_pan.pos']!).toBeGreaterThan(40); // 0,8 rad ≈ 45,8°
    for (const k of Object.keys(lead)) expect(Math.abs(fol[k]! - lead[k]!), k).toBeLessThan(1);
    expect(checkGoals(s)).toBe(0);
    expect(await s.rt.getState()).toBe('teleop');
    // lệnh twin không ghi Goal_Position của leader: leader vẫn tắt torque, chỉ dời vị trí cơ học
    expect(s.rig.bus('leader').servos.every((x) => x.getRaw('Torque_Enable') === 0)).toBe(true);
    await s.clock.drive(s.rt.stop());
  });

  it('T2.7c twinPlay clip 10 s lúc teleop: tần số và jitter đạt T2.1', async () => {
    const s = sim(true);
    await teleop(s);
    const t0 = s.clock.now();
    await s.clock.drive(s.rt.twinPlay({ role: 'leader', clip: { kind: 'trajectory', seed: 4 } }));
    await s.clock.runFor(10_000);
    const ticks = s.events['runtime.tick'].filter((e) => e.t > t0 + 1_000).map((e) => e.payload);
    const hz = ticks.reduce((a, t) => a + t.hz, 0) / ticks.length;
    const jitter = Math.max(...ticks.map((t) => t.jitterP95Ms));
    console.info(
      `T2.7c: ${ticks.length} cửa sổ, hz TB ${hz.toFixed(3)}, jitter p95 lớn nhất ${jitter.toFixed(2)} ms`,
    );
    expect(Math.abs(hz - 30)).toBeLessThanOrEqual(0.3);
    expect(jitter).toBeLessThanOrEqual(5);
    expect(checkGoals(s)).toBe(0);
    // leader thật sự chạy theo clip
    const pans = s.events['runtime.joints']
      .filter((e) => e.payload.role === 'leader')
      .map((e) => e.payload.values['shoulder_pan.pos']!);
    expect(percentile(pans, 0.95) - percentile(pans, 0.05)).toBeGreaterThan(20);
    await s.clock.drive(s.rt.stop());
  });

  it('dừng khẩn giữa clip: clip dừng (leader đứng yên)', async () => {
    const s = sim();
    await teleop(s);
    await s.clock.drive(s.rt.twinPlay({ role: 'leader', clip: { kind: 'trajectory', seed: 2 } }));
    await s.clock.runFor(2_000);
    await s.clock.drive(s.rt.estop());
    expect(s.rig.arm('leader').currentMotion.motion.kind).toBe('hold');
    const pos = s.rig.bus('leader').servos.map((x) => x.actualPosition);
    await s.clock.runFor(2_000);
    const after = s.rig.bus('leader').servos.map((x) => {
      x.update(s.clock.now());
      return x.actualPosition;
    });
    expect(after).toEqual(pos);
  });

  it('tay chưa kết nối: lệnh twin bị từ chối', async () => {
    const s = sim();
    await expect(
      s.clock.drive(s.rt.twinSetJoints({ role: 'leader', joints: { gripper: 1 } })),
    ).rejects.toMatchObject({ code: 'runtime.invalid_argument' });
  });

  it('T2.7b tay WebSerial: lệnh twin bị từ chối, 0 gói ra transport', async () => {
    // Cổng WebSerial giả nối với một bus ảo theo đồng hồ thật; đếm mọi lần ghi ra cổng.
    const clock = new PerformanceClock();
    const bus = new VirtualStsBus({
      clock: { now: () => clock.now(), sleep: (ms) => clock.sleepUntil(clock.now() + ms) },
    });
    const port = webSerialOver(bus);
    const rt = createControlRuntime({
      clock,
      serial: { getPorts: () => Promise.resolve([port]) },
      emit: () => undefined,
    });
    await rt.connect({
      role: 'leader',
      type: 'so101_leader',
      buses: { main: { kind: 'webserial', portIndex: 0 } },
    });
    const before = port.writes;
    expect(before).toBeGreaterThan(0);
    await expect(
      rt.twinSetJoints({ role: 'leader', joints: { shoulder_pan: 0.5 } }),
    ).rejects.toMatchObject({
      code: 'runtime.invalid_argument',
    });
    await expect(rt.twinPlay({ role: 'leader', clip: { kind: 'sweep' } })).rejects.toMatchObject({
      code: 'runtime.invalid_argument',
    });
    await expect(rt.simFault({ role: 'leader', fault: 'disconnect' })).rejects.toMatchObject({
      code: 'runtime.invalid_argument',
    });
    await new Promise((r) => setTimeout(r, 50));
    expect(port.writes).toBe(before);
    expect(bus.isUnplugged).toBe(false);
    await rt.disconnect('leader');
  });
});

/** Cổng WebSerial giả: luồng ghi vào `peer.hostWrite`, luồng đọc kéo từ `peer.hostRead`. */
function webSerialOver(peer: SerialPeer): WebSerialPortLike & { writes: number } {
  let readable: ReadableStream<Uint8Array> | null = null;
  let writable: WritableStream<Uint8Array> | null = null;
  const port = {
    writes: 0,
    open() {
      readable = new ReadableStream<Uint8Array>({
        async pull(c) {
          for (;;) {
            const b = peer.hostRead(256);
            if (b.length > 0) {
              c.enqueue(b);
              return;
            }
            await new Promise((r) => setTimeout(r, 0.5));
          }
        },
      });
      writable = new WritableStream<Uint8Array>({
        write(chunk) {
          port.writes++;
          peer.hostWrite(chunk);
        },
      });
      return Promise.resolve();
    },
    close: () => Promise.resolve(),
    get readable() {
      return readable;
    },
    get writable() {
      return writable;
    },
  };
  return port;
}
