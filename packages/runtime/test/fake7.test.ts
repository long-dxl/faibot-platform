// SPDX-License-Identifier: Apache-2.0
// WP-106, T1.6 (phần runtime): tay giả 7 khớp hai bus (`fake7_*` của HAL, `VirtualFake7` của sim) chạy qua
// cùng runtime và lớp an toàn với SO-101: T2.3 (2% gói đọc mất: 0 goal ngoài [range_min, range_max], bước mỗi
// tick ≤ giới hạn) trên thanh ghi của cả hai bus, và dừng khẩn tắt torque mọi servo trên cả hai bus.
// Runtime dựng thẳng bằng `Runtime` (không qua `createControlRuntime`, vì kit ảo của worker chỉ có một bus mỗi tay).
import type {
  ArmConnectRequest,
  ArmRole,
  ConnectContext,
  JointMap,
  RuntimeEvents,
} from '@faibotic/contracts';
import { createFake7Plugin } from '@faibotic/hal';
import { FAKE7_LAYOUT, VirtualFake7, type Fake7Bus, type VbusRequest } from '@faibotic/sim';
import { FakeSerialTransport } from '@faibotic/transport';
import { describe, expect, it } from 'vitest';
import { Runtime, VirtualClock, type RuntimeDeps } from '../src/index.ts';
import { simClockOf } from '../src/worker/index.ts';
import { rng, testNormalizer } from './fakes.ts';

const SYNC_READ = 0x82;
const SYNC_WRITE = 0x83;
const GOAL = 42;
const PRESENT_POSITION = 56;
const BUSES = ['base', 'wrist'] as const;

interface GoalWrite {
  readonly bus: Fake7Bus;
  readonly id: number;
  readonly goal: number;
}

type Log = { [K in keyof RuntimeEvents]: { t: number; payload: RuntimeEvents[K] }[] };

/** Leader bị cầm lắc mạnh: vượt biên cơ khí, thỉnh thoảng nhảy xa (vị trí cơ học, bước). */
function wildHand(vf: VirtualFake7, seed: number) {
  const r = rng(seed);
  const jump: Record<string, number> = {};
  let next = 0;
  return (bus: Fake7Bus, t: number) => {
    if (t >= next) {
      for (const j of FAKE7_LAYOUT) jump[j.name] = (r() - 0.5) * 1600;
      next = t + 300 + 1500 * r();
    }
    FAKE7_LAYOUT.forEach((j, i) => {
      if (j.bus !== bus) return;
      vf.setActual(j.name, vf.center[j.name]! + 1100 * Math.sin(t / 700 + i) + jump[j.name]!);
    });
  };
}

function setup(
  o: { loss?: number; seed?: number; hang?: Partial<Record<ArmRole, Fake7Bus>> } = {},
) {
  const seed = o.seed ?? 1;
  const clock = new VirtualClock();
  const sim = simClockOf(clock);
  const goals: GoalWrite[] = [];
  // `loss`: tỉ lệ lần SYNC_READ của một bus bị mất một gói trả lời (luật lỗi áp cho từng gói trả lời).
  const fault = (n: number) =>
    o.loss
      ? [
          {
            kind: 'drop' as const,
            probability: 1 - Math.pow(1 - o.loss, 1 / n),
            instruction: SYNC_READ,
          },
        ]
      : [];
  // `hang`: bus nuốt mọi gói lệnh (servo không xử lý, không trả lời) từ khi bật `hung.on`.
  const hung = { on: false };
  const busOpts = (role: ArmRole) => {
    const drop = (b: Fake7Bus) => () => hung.on && o.hang?.[role] === b;
    return {
      base: { faults: fault(4), dropRequest: drop('base') },
      wrist: { faults: fault(3), dropRequest: drop('wrist') },
    };
  };
  let hand: ((bus: Fake7Bus, t: number) => void) | null = null;
  const leader: VirtualFake7 = new VirtualFake7({
    clock: sim,
    seed: seed * 2,
    bus: busOpts('leader'),
    onRequest: (bus, req) => {
      if (req.instruction === SYNC_READ && req.params[0] === PRESENT_POSITION)
        hand?.(bus, req.atMs);
    },
  });
  hand = wildHand(leader, seed);
  const follower = new VirtualFake7({
    clock: sim,
    seed: seed * 2 + 1,
    bus: busOpts('follower'),
    onRequest: (bus: Fake7Bus, req: VbusRequest) => {
      if (req.instruction !== SYNC_WRITE || req.params[0] !== GOAL) return;
      const p = req.params;
      const len = p[1]!;
      for (let i = 2; i + len < p.length + 1; i += len + 1) {
        const raw = p[i + 1]! | (p[i + 2]! << 8);
        goals.push({ bus, id: p[i]!, goal: raw & 0x8000 ? -(raw & 0x7fff) : raw });
      }
    },
  });
  const arms: Record<ArmRole, VirtualFake7> = { leader, follower };
  for (const a of [leader, follower]) a.writeCalibration(a.calibration());
  const events: Log = {
    'runtime.state': [],
    'runtime.tick': [],
    'runtime.joints': [],
    'runtime.error': [],
    'runtime.calibration.range': [],
    'runtime.record': [],
    'runtime.servo': [],
  };
  const opened: Record<ArmRole, Record<string, FakeSerialTransport>> = {
    leader: {},
    follower: {},
  };
  const deps: RuntimeDeps = {
    clock,
    plugins: {
      fake7_leader: createFake7Plugin('leader', { clock: sim }),
      fake7_follower: createFake7Plugin('follower', { clock: sim }),
    },
    openTransports: async (req: ArmConnectRequest): Promise<ConnectContext> => {
      const transports: Record<string, FakeSerialTransport> = {};
      for (const name of Object.keys(req.buses)) {
        const t = new FakeSerialTransport(arms[req.role].buses[name as Fake7Bus]);
        await t.open({ baudRate: 1_000_000 });
        transports[name] = t;
      }
      opened[req.role] = transports;
      return { transports };
    },
    emit: (e, payload) =>
      (events[e] as { t: number; payload: unknown }[]).push({ t: clock.now(), payload }),
    // Biên kẹp của lớp an toàn: công thức LeRobot 0.6.1 của test (lõi runtime không nhập lerobot-compat);
    // thiết bị vẫn quy đổi bằng bản của lerobot-compat trong HAL, T2.3 đo trên thanh ghi.
    createNormalizer: testNormalizer,
  };
  const rt = new Runtime(deps);
  const req = (role: ArmRole): ArmConnectRequest => ({
    role,
    type: `fake7_${role}`,
    buses: { base: { kind: 'fake' }, wrist: { kind: 'fake' } },
  });
  return { clock, rt, leader, follower, goals, events, req, opened, hung };
}

type Setup = ReturnType<typeof setup>;

async function connectBoth(s: Setup) {
  for (const role of ['leader', 'follower'] as const) {
    await s.clock.drive(s.rt.connect(s.req(role)));
    const c = await s.clock.drive(s.rt.readCalibration(role));
    await s.clock.drive(s.rt.useCalibration({ role, calibration: c }));
  }
}

/** JointMap leader → follower, phóng 1,5 lần để lệnh vượt biên follower (kiểm kẹp biên). */
const MAP: JointMap = {
  leaderType: 'fake7_leader',
  followerType: 'fake7_follower',
  rules: FAKE7_LAYOUT.map((j) => ({ leader: j.name, follower: j.name, scale: 1.5, offset: 0 })),
};

/**
 * T2.3 trên thanh ghi hai bus: mọi Goal_Position ghi xuống follower nằm trong [Min, Max]_Position_Limit của
 * đúng servo (bus, ID); bước ≤ giới hạn (khớp thân 5° ≈ 57 bước + 1 do int(); gripper 5% dải + 1).
 */
function checkGoals(s: Setup) {
  const cal = s.follower.calibration();
  const key = (bus: string, id: number) => `${bus}/${id}`;
  const byKey = new Map(FAKE7_LAYOUT.map((j) => [key(j.bus, j.id), { j, c: cal[j.name]! }]));
  const last = new Map<string, number>();
  let out = 0;
  let over = 0;
  let maxStep = 0;
  let clamped = 0;
  const perBus = { base: 0, wrist: 0 };
  for (const g of s.goals) {
    const k = key(g.bus, g.id);
    const { j, c } = byKey.get(k)!;
    perBus[g.bus]++;
    if (g.goal < c.range_min || g.goal > c.range_max) out++;
    if (g.goal === c.range_min || g.goal === c.range_max) clamped++;
    const prev = last.get(k);
    if (prev !== undefined) {
      const st = Math.abs(g.goal - prev);
      maxStep = Math.max(maxStep, st);
      const lim =
        j.name === 'gripper'
          ? Math.ceil((5 * (c.range_max - c.range_min)) / 100) + 1
          : Math.ceil((5 * 4095) / 360) + 1;
      if (st > lim) over++;
    }
    last.set(k, g.goal);
  }
  return { out, over, maxStep, clamped, perBus };
}

const torques = (a: VirtualFake7) => a.servos().map((x) => x.getRaw('Torque_Enable'));

describe('T1.6 → T2.3 tay giả 7 khớp hai bus qua runtime', () => {
  it('fake7.connect: thiếu bus wrist → runtime.invalid_argument; đủ hai bus thì chẩn đoán 7 khớp đạt', async () => {
    const s = setup();
    await expect(
      s.clock.drive(
        s.rt.connect({ ...s.req('follower'), buses: { base: { kind: 'fake' as const } } }),
      ),
    ).rejects.toMatchObject({ code: 'runtime.invalid_argument' });
    await s.clock.drive(s.rt.connect(s.req('follower')));
    const d = await s.clock.drive(s.rt.diagnose('follower'));
    expect(d).toHaveLength(7);
    expect(d.filter((x) => x.level === 'error')).toEqual([]);
  });

  for (const seed of [1, 2]) {
    it(`fake7.T2.3 seed ${seed}: 2% lần SYNC_READ mất gói, leader lắc mạnh 3 phút → 0 goal ngoài biên, bước ≤ giới hạn, cả hai bus`, async () => {
      const s = setup({ loss: 0.02, seed });
      await connectBoth(s);
      await s.clock.drive(s.rt.setTorque({ role: 'follower', on: true }));
      let faults = 0;
      const end = s.clock.now() + 3 * 60_000;
      while (s.clock.now() < end) {
        await s.clock.drive(s.rt.startTeleop({ map: MAP, fps: 30 }));
        while (s.clock.now() < end && (await s.rt.getState()) === 'teleop') {
          await s.clock.runFor(1_000);
        }
        if ((await s.rt.getState()) === 'fault') {
          faults++;
          await s.clock.drive(s.rt.reset());
          await s.clock.drive(s.rt.setTorque({ role: 'follower', on: true }));
        }
      }
      if ((await s.rt.getState()) === 'teleop') await s.clock.drive(s.rt.stop());
      const g = checkGoals(s);
      const lost = BUSES.map(
        (b) => s.leader.buses[b].faultLog.length + s.follower.buses[b].faultLog.length,
      );
      console.info(
        `WP-106 T2.3 fake7 seed ${seed} (2% mất gói, 3 phút): goal base ${g.perBus.base}, wrist ${g.perBus.wrist}, ` +
          `gói mất base ${lost[0]}, wrist ${lost[1]}, ngoài biên ${g.out}, vượt bước ${g.over}, ` +
          `bước lớn nhất ${g.maxStep}, goal chạm biên ${g.clamped}, phiên dừng do watchdog ${faults}`,
      );
      // ~5.400 tick × (4 + 3) goal
      expect(g.perBus.base).toBeGreaterThan(5_000 * 4 * 0.9);
      expect(g.perBus.wrist).toBeGreaterThan(5_000 * 3 * 0.9);
      expect(lost[0]! + lost[1]!).toBeGreaterThan(50);
      expect(g.clamped).toBeGreaterThan(0);
      expect(g.out).toBe(0);
      expect(g.over).toBe(0);
    }, 300_000);
  }

  it('fake7.T2.3.control: đối chứng, tắt kẹp biên và giới hạn bước thì cùng kịch bản có goal ngoài biên và vượt bước', async () => {
    const s = setup({ seed: 1 });
    await connectBoth(s);
    await s.clock.drive(
      s.rt.setSafety({ maxRelativeTarget: null, watchdogMs: 200, clampToRange: false }),
    );
    await s.clock.drive(s.rt.setTorque({ role: 'follower', on: true }));
    await s.clock.drive(s.rt.startTeleop({ map: MAP, fps: 30 }));
    await s.clock.runFor(20_000);
    await s.clock.drive(s.rt.stop());
    const g = checkGoals(s);
    expect(g.out).toBeGreaterThan(0);
    expect(g.over).toBeGreaterThan(0);
  });

  it('fake7.estop: dừng khẩn giữa teleop → mọi servo follower trên cả hai bus tắt torque ≤ 200 ms, trạng thái estopped', async () => {
    const s = setup();
    await connectBoth(s);
    await s.clock.drive(s.rt.setTorque({ role: 'follower', on: true }));
    expect(torques(s.follower)).toEqual([1, 1, 1, 1, 1, 1, 1]);
    await s.clock.drive(s.rt.startTeleop({ map: MAP, fps: 30 }));
    await s.clock.runFor(2_000);
    const t0 = s.clock.now();
    await s.clock.drive(s.rt.estop());
    expect(s.clock.now() - t0).toBeLessThanOrEqual(200);
    expect(await s.rt.getState()).toBe('estopped');
    expect(torques(s.follower)).toEqual([0, 0, 0, 0, 0, 0, 0]);
    expect(torques(s.leader)).toEqual([0, 0, 0, 0, 0, 0, 0]);
    for (const b of BUSES) {
      expect(
        s.follower.buses[b].received.some(
          (r) => r.id === 0xfe && r.instruction === 0x03 && r.params[0] === 40 && r.params[1] === 0,
        ),
        b,
      ).toBe(true);
    }
    // sau dừng khẩn không còn goal nào ghi xuống follower trên bus nào
    const n = s.goals.length;
    await s.clock.runFor(1_000);
    expect(s.goals.length).toBe(n);
  });
  it('fake7.estop.parallel: bus đầu của mỗi tay treo → mọi servo trên các bus còn lại nhận lệnh tắt torque ngay lúc dừng khẩn, không chờ bus treo', async () => {
    // Bus treo đặt ở vị trí gọi đầu tiên (leader trước follower, `base` trước `wrist`): nếu đường khẩn chạy
    // tuần tự theo tay hoặc theo bus thì lệnh tắt của các bus sau phải chờ bus treo hết hạn đọc lại.
    const s = setup({ hang: { leader: 'base', follower: 'base' } });
    await connectBoth(s);
    await s.clock.drive(s.rt.setTorque({ role: 'follower', on: true }));
    await s.clock.drive(s.rt.setTorque({ role: 'leader', on: true }));
    expect(torques(s.follower)).toEqual([1, 1, 1, 1, 1, 1, 1]);
    expect(torques(s.leader)).toEqual([1, 1, 1, 1, 1, 1, 1]);
    s.hung.on = true;
    const t0 = s.clock.now();
    await s.clock.drive(s.rt.estop());
    const elapsed = s.clock.now() - t0;
    // hai bus treo không xác nhận được: báo rút nguồn, nêu đúng hai tay
    expect(await s.rt.getState()).toBe('fault');
    const err = s.events['runtime.error'].at(-1)!.payload;
    expect(err.code).toBe('runtime.estop_incomplete');
    expect(String(err.detail?.['roles']).split(',').sort()).toEqual(['follower', 'leader']);
    const isOff = (r: { id: number; instruction: number; params: Uint8Array }) =>
      r.instruction === 0x03 && r.params[0] === 40 && r.params[1] === 0;
    const arms = { leader: s.leader, follower: s.follower } as const;
    const firstOff: string[] = [];
    for (const role of ['leader', 'follower'] as const) {
      const vf = arms[role];
      for (const b of BUSES) {
        // gói tắt quảng bá đầu tiên ra dây của mọi bus (kể cả bus treo) trong ≤ 1 ms sau lệnh dừng khẩn
        const first = vf.buses[b].received.find((r) => r.atMs >= t0 && r.id === 0xfe && isOff(r));
        expect(first, `${role}/${b}`).toBeDefined();
        expect(first!.atMs - t0, `${role}/${b}`).toBeLessThanOrEqual(1);
        firstOff.push(
          `${role}/${b}: +${(first!.atMs - t0).toFixed(3)} ms${first!.lost ? ' (nuốt)' : ''}`,
        );
        if (b === 'base') continue;
        // bus không treo: servo xử lý ngay gói quảng bá đó, torque tắt hết
        expect(first!.lost, `${role}/${b}`).toBeNull();
        for (const j of FAKE7_LAYOUT.filter((x) => x.bus === b)) {
          expect(vf.servo(j.name).getRaw('Torque_Enable'), `${role}.${j.name}`).toBe(0);
        }
      }
    }
    // bus treo chiếm phần lớn thời gian dừng khẩn (đọc lại tới hạn), nên +≤1 ms ở trên là song song thật
    expect(elapsed).toBeGreaterThan(20);
    console.log(`  dừng khẩn ${elapsed.toFixed(1)} ms; gói tắt đầu tiên: ${firstOff.join('; ')}`);
  });
});
