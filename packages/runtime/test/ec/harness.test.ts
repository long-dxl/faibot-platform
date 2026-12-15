// SPDX-License-Identifier: Apache-2.0
// Rig chèn lỗi (./harness.ts): tự kiểm cơ chế đo và test mẫu EC.P.1. Bảng `ec.harness.catalog` chạy mọi loại lỗi
// trên cả hai robot ảo và in số đo; chỉ đòi rig không crash, còn kỳ vọng từng ca là việc của test EC.P.* riêng.
import { afterEach, describe, expect, it } from 'vitest';
import {
  EC,
  EcRig,
  INST,
  decodeWrites,
  ec,
  summary,
  verdict,
  worstPhase,
  type EcFault,
  type EcRobot,
} from './harness.ts';

const rigs: EcRig[] = [];
async function teleop(robot: EcRobot = 'so101'): Promise<EcRig> {
  const r = await EcRig.teleop({ robot });
  rigs.push(r);
  return r;
}
afterEach(() => {
  for (const r of rigs.splice(0)) r.close();
});

describe('ec.harness: cơ chế đo', () => {
  it('ec.harness.decode: giải WRITE và SYNC_WRITE ra Torque_Enable, Goal_Position (dấu bit 15), Goal_Velocity', () => {
    const w = decodeWrites({
      id: 3,
      instruction: INST.WRITE,
      params: Uint8Array.from([40, 1]),
      atMs: 0,
    });
    expect(w).toEqual([{ id: 3, reg: 'torque', value: 1 }]);
    // SYNC_WRITE từ 42, 2 byte mỗi servo: servo 1 → 2048, servo 2 → −5 (0x8005)
    const s = decodeWrites({
      id: 0xfe,
      instruction: INST.SYNC_WRITE,
      params: Uint8Array.from([42, 2, 1, 0x00, 0x08, 2, 0x05, 0x80]),
      atMs: 0,
    });
    expect(s).toEqual([
      { id: 1, reg: 'goal_pos', value: 2048 },
      { id: 2, reg: 'goal_pos', value: -5 },
    ]);
    // khối 40..47 phủ cả ba thanh ghi
    const all = decodeWrites({
      id: 5,
      instruction: INST.WRITE,
      params: Uint8Array.from([40, 0, 0, 0x10, 0x00, 0, 0, 0x64, 0x80]),
      atMs: 0,
    });
    expect(all.map((x) => [x.reg, x.value])).toEqual([
      ['torque', 0],
      ['goal_pos', 16],
      ['goal_vel', -100],
    ]);
  });

  it('ec.harness.teleop: follower SO-101 nhận goal chuyển động thật trước khi chèn; không lỗi nào khi không chèn', async () => {
    const r = await teleop();
    const moving = r.writes.filter((w) => w.reg === 'goal_pos');
    expect(moving.length).toBeGreaterThan(20 * 6);
    // Không chèn gì: cửa sổ 1 s không fault, vẫn có lệnh chuyển động.
    const i = await r.inject({ kind: 'worker_stall', ms: 0 });
    const rep = await r.measure(i, 1_000);
    expect(rep.detectMs).toBeNull();
    expect(rep.motionWrites).toBeGreaterThan(0);
    expect(verdict(rep, 'none')).toEqual([]);
  });

  it('ec.harness.phase: chèn đúng pha trong chu kỳ 30 Hz (tính từ gói goal cuối)', async () => {
    const r = await teleop();
    for (const ph of EC.injectPhases) {
      await r.alignPhase(ph);
      const last = [...r.writes].reverse().find((w) => w.reg === 'goal_pos')!;
      const off = (r.clock.now() - last.t) / EC.tickMs;
      expect(Math.abs(off - ph)).toBeLessThan(0.05);
    }
  });
});

describe('EC.P.1 (mẫu dùng rig): rút USB giữa teleop', () => {
  for (const role of ['follower', 'leader'] as const) {
    it(
      ec(
        'EC.P.1',
        `rút USB ${role} giữa teleop, mọi pha: fault ≤ 200 ms, không lệnh chuyển động sau đó, giữ rồi tắt lực`,
      ),
      async () => {
        const { worst, all } = await worstPhase(async (phase) => {
          const r = await teleop();
          const i = await r.inject({ kind: 'bus_loss', role }, phase);
          return r.measure(i);
        });
        console.info(summary(`EC.P.1 ${role} (xấu nhất / ${all.length} pha)`, worst));
        for (const rep of all) {
          expect(verdict(rep, 'hold'), `pha ${all.indexOf(rep)}`).toEqual([]);
          expect(rep.codes).toContain('bus.disconnected');
        }
        if (role === 'leader') {
          // follower còn cắm: giữ vị trí tới hạn rồi nhận lệnh tắt lực
          expect(worst.torqueOffMs).not.toBeNull();
          expect(worst.torqueOffMs!).toBeGreaterThanOrEqual(EC.faultHoldMs - EC.tickMs);
        } else {
          expect(worst.torqueUnreachable.length).toBe(6);
        }
      },
    );
  }
});

/**
 * Lỗi chạy được trên robot nào, kèm hành vi mong đợi (đã chốt 24/11/2026; kiểm ở test EC.P.* ghi trong `test`):
 * `hold` = fault ≤ 200 ms, ngừng lệnh ≤ 200 ms, giữ lực 3 s rồi tắt; `warn` = chỉ cảnh báo, phiên chạy tiếp.
 */
const CATALOG: { robot: EcRobot; fault: EcFault; base?: boolean; expect: string }[] = [
  { robot: 'so101', fault: { kind: 'bus_loss' }, expect: 'hold, bus.disconnected (EC.P.1)' },
  {
    robot: 'so101',
    fault: { kind: 'servo_silent' },
    expect: 'hold, bus.timeout no_feedback (EC.P.14)',
  },
  {
    robot: 'so101',
    fault: { kind: 'servo_flag', flag: 'overheat' },
    expect: 'hold, bus.overheat (EC.P.15)',
  },
  {
    robot: 'so101',
    fault: { kind: 'servo_flag', flag: 'overload' },
    expect: 'hold, bus.stall (EC.P.16)',
  },
  {
    robot: 'so101',
    fault: { kind: 'servo_flag', flag: 'low_voltage' },
    expect: 'warn bus.low_voltage, không fault (EC.P.17)',
  },
  {
    robot: 'so101',
    fault: { kind: 'reply_garbage', probability: 0.3 },
    expect: 'không crash; mất phản hồi quá hạn watchdog thì hold',
  },
  {
    robot: 'so101',
    fault: { kind: 'worker_stall', ms: 1_000 },
    expect: 'fault runtime.watchdog ở tick đầu khi tỉnh',
  },
  { robot: 'so101', fault: { kind: 'estop' }, expect: 'estop ≤ 400 ms' },
  {
    robot: 'm1lite',
    fault: { kind: 'bus_loss', bus: 'right' },
    base: true,
    expect: 'fault bus.disconnected',
  },
  {
    robot: 'm1lite',
    fault: { kind: 'servo_silent' },
    expect: 'fault ≤ 200 ms, HAL tắt lực (EC.P.14)',
  },
  {
    robot: 'm1lite',
    fault: { kind: 'servo_flag', flag: 'overheat' },
    expect: 'hold, bus.overheat (EC.P.15)',
  },
  {
    robot: 'm1lite',
    fault: { kind: 'servo_flag', flag: 'overload' },
    expect: 'hold, bus.stall (EC.P.16)',
  },
  {
    robot: 'm1lite',
    fault: { kind: 'servo_flag', flag: 'low_voltage' },
    expect: 'warn bus.low_voltage, không fault (EC.P.17)',
  },
  {
    robot: 'm1lite',
    fault: { kind: 'reply_garbage', probability: 0.3 },
    expect: 'không crash; mất phản hồi quá hạn watchdog thì hold',
  },
  {
    robot: 'm1lite',
    fault: { kind: 'nan_command' },
    base: true,
    expect: 'lệnh bỏ, runtime.invalid_argument, đế về 0 ≤ 250 ms (EC.P.19)',
  },
  {
    robot: 'm1lite',
    fault: { kind: 'worker_stall', ms: 1_000 },
    base: true,
    expect: 'trong lúc treo đế giữ lệnh cuối (R-5); tỉnh thì fault, đế về 0 (EC.P.20)',
  },
  {
    robot: 'm1lite',
    fault: { kind: 'lift_stall' },
    expect: 'fault bus.stall lift_overload ≤ 200 ms, lift tắt lực, tay giữ (EC.P.18)',
  },
  { robot: 'm1lite', fault: { kind: 'deadman' }, base: true, expect: 'đế về 0, hal.base_watchdog' },
  { robot: 'm1lite', fault: { kind: 'estop' }, base: true, expect: 'estop ≤ 400 ms' },
];

describe('ec.harness.catalog: mọi loại lỗi chèn được, rig đo được, không crash', () => {
  for (const c of CATALOG) {
    const name = `${c.robot}/${c.fault.kind}${'flag' in c.fault ? `.${c.fault.flag}` : ''}`;
    it(`ec.harness.catalog.${name}`, async () => {
      const r = await teleop(c.robot);
      if (c.base) {
        r.driveBase({ base: { x: 0.1, y: 0, theta: 0 } });
        await r.clock.runFor(500);
      }
      if (c.fault.kind === 'lift_stall') {
        r.driveBase({ liftMmPerS: 20 });
        await r.clock.runFor(300);
      }
      const i = await r.inject(c.fault, 0.5);
      const rep = await r.measure(i);
      r.stopBase();
      console.info(`${summary(`ec.harness.catalog.${name}`, rep)} | mong đợi: ${c.expect}`);
      expect(rep.t0).toBe(i.t0);
      expect(rep.unhandled).toBe(0);
      expect(rep.codes).not.toContain('runtime.internal');
    });
  }
});
