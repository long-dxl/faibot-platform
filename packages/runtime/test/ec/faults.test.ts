// SPDX-License-Identifier: Apache-2.0
// Lỗi an toàn bộ chèn lỗi (./harness.ts) tìm ra ngày 24/11/2026, sửa ở lane rt-faults. Mỗi ca chạy trên rig đồng hồ
// ảo, đo từ nhật ký gói lệnh của bus ảo, ngưỡng chỉ lấy từ tooling/ec/thresholds.json (`EC`), luôn chạy mọi pha
// `EC.injectPhases` và xét ca xấu nhất. Bảng ca và hành vi mong đợi: cuối ./harness.test.ts (`CATALOG`).
import { afterEach, describe, expect, it } from 'vitest';
import {
  EC,
  EcRig,
  ec,
  summary,
  verdict,
  worstPhase,
  type EcFault,
  type EcRobot,
  type SafeReport,
} from './harness.ts';
import { m1LiteSimPluginOptions } from '../../src/worker/index.ts';

/**
 * Hạn đế đứng yên thật sau khi bắt đầu phanh (chế độ `stop` của README: watchdog đế cộng dốc phanh): `baseWatchdogMs`
 * cộng thời gian dốc phanh mềm từ `v` (m/s) theo trần gia tốc nhỏ nhất của đế ảo (số của plugin, không viết tay).
 */
function brakeLimitMs(v: number): number {
  const accel = Math.min(...M1_SIM_BASE.limits.map((l) => l.linearAccelMps2));
  return EC.baseWatchdogMs + (1000 * v) / accel;
}
const M1_SIM_BASE = m1LiteSimPluginOptions(() => Promise.resolve(false)).base;

const rigs: EcRig[] = [];
async function teleop(robot: EcRobot = 'so101'): Promise<EcRig> {
  const r = await EcRig.teleop({ robot });
  rigs.push(r);
  return r;
}
afterEach(() => {
  for (const r of rigs.splice(0)) r.close();
});

/** Lỗi đầu tiên `runtime.error` sau t0 (lỗi gây fault). */
function firstError(r: EcRig, t0: number) {
  return r.events['runtime.error'].find((e) => e.t >= t0)?.payload;
}

describe('EC.P.14: một servo follower im lặng giữa teleop', () => {
  it(
    ec(
      'EC.P.14',
      'SO-101, servo wrist_flex im lặng, mọi pha: fault ≤ 200 ms, ngừng lệnh ≤ 200 ms, giữ vị trí, tắt lực sau hạn giữ, mã bus.timeout',
    ),
    async () => {
      const { worst, all } = await worstPhase(async (phase) => {
        const r = await teleop();
        const i = await r.inject({ kind: 'servo_silent' }, phase);
        const rep = await r.measure(i);
        expect(firstError(r, i.t0)).toMatchObject({
          code: 'bus.timeout',
          detail: { role: 'follower', reason: 'no_feedback', holdMs: EC.faultHoldMs },
        });
        expect(String(firstError(r, i.t0)!.detail!['missing'])).toContain('4');
        return rep;
      });
      console.info(summary(`EC.P.14 so101 (xấu nhất / ${all.length} pha)`, worst));
      for (const rep of all) {
        // Servo im lặng không xác nhận được lệnh tắt; mọi servo khác phải nhận lệnh tắt sau hạn giữ.
        expect(verdict(rep, 'hold', { allowUnconfirmed: true })).toEqual([]);
        expect(rep.torqueUnconfirmed.filter((k) => k !== 'follower:main#4')).toEqual([]);
        expect(rep.firstTorqueOffMs).not.toBeNull();
        expect(rep.codes[0]).toBe('bus.timeout');
      }
    },
  );

  it(
    ec(
      'EC.P.14',
      'M1 bản gọn, servo tay mất nguồn (đối chứng): fault ≤ 200 ms, ngừng lệnh ≤ 200 ms',
    ),
    async () => {
      const { worst, all } = await worstPhase(async (phase) => {
        const r = await teleop('m1lite');
        const i = await r.inject({ kind: 'servo_silent' }, phase);
        return r.measure(i);
      });
      console.info(summary(`EC.P.14 m1lite (xấu nhất / ${all.length} pha)`, worst));
      for (const rep of all) {
        // Servo mất nguồn: HAL tắt lực ngay (servo đã không giữ lực), nên chỉ đòi phần phát hiện và ngừng lệnh.
        expect(verdict(rep, 'stop')).toEqual([]);
        expect(rep.detectMs).not.toBeNull();
        expect(rep.detectMs!).toBeLessThanOrEqual(EC.faultDetectMs);
        expect(rep.codes.length).toBeGreaterThan(0);
      }
    },
  );
});

/** Cờ lỗi servo kéo dài trên follower: giữ rồi tắt lực, mã theo bit. */
function flagHold(id: string, flag: 'overheat' | 'overload', code: string) {
  for (const robot of ['so101', 'm1lite'] as const) {
    it(
      ec(
        id,
        `${robot}: bit ${flag} giữ nguyên ở một khớp tay follower, mọi pha: fault ${code} ≤ 200 ms, ngừng lệnh ≤ 200 ms, giữ rồi tắt lực`,
      ),
      async () => {
        const { worst, all } = await worstPhase(async (phase) => {
          const r = await teleop(robot);
          const i = await r.inject({ kind: 'servo_flag', flag }, phase);
          return r.measure(i);
        });
        console.info(summary(`${id} ${robot} (xấu nhất / ${all.length} pha)`, worst));
        for (const rep of all) {
          expect(verdict(rep, 'hold')).toEqual([]);
          expect(rep.codes[0]).toBe(code);
          expect(rep.torqueOffMs).not.toBeNull();
        }
      },
    );
  }
}

describe('EC.P.15: quá nhiệt giữa teleop (bit OVERHEAT)', () => {
  flagHold('EC.P.15', 'overheat', 'bus.overheat');

  it(
    ec('EC.P.15', 'SO-101: bit OVERHEAT chỉ trong một gói, lặp 20 lần: không fault (lọc nhiễu)'),
    async () => {
      const r = await teleop();
      const bus = r.rig.bus('follower');
      const fault: EcFault = { kind: 'servo_flag', flag: 'overheat' };
      const i = await r.inject(fault, 0.5);
      // `inject` đã bật bit; tắt ngay sau đúng một lần đọc, rồi lặp lại cách 300 ms.
      for (let k = 0; k < 20; k++) {
        if (k > 0) bus.setCondition(3, 'overheat');
        await r.clock.runFor(EC.tickMs);
        bus.setCondition(3, 'overheat', false);
        await r.clock.runFor(300);
      }
      const rep = r.report(i, r.clock.now() - i.t0);
      console.info(summary('EC.P.15 nhiễu', rep));
      expect(verdict(rep, 'none')).toEqual([]);
      expect(rep.codes).toEqual([]);
    },
  );
});

describe('EC.P.16: quá tải khớp tay (bit OVERLOAD, khớp kẹt)', () => {
  flagHold('EC.P.16', 'overload', 'bus.stall');
});

describe('EC.P.16: kẹp giữ vật (miễn OVERLOAD do plugin khai, chốt 25/11/2026)', () => {
  for (const [robot, servo] of [
    ['so101', 6],
    ['m1lite', 'arm_left_gripper'],
  ] as const) {
    it(
      ec(
        'EC.P.16',
        `${robot}: kẹp báo OVERLOAD liên tục 5 s: không fault, có cảnh báo runtime.servo bus.stall đúng motor`,
      ),
      async () => {
        const r = await teleop(robot);
        const i = await r.inject({ kind: 'servo_flag', flag: 'overload', servo }, 0.5);
        const rep = await r.measure(i, 5_000);
        console.info(summary(`EC.P.16 kẹp ${robot}`, rep));
        expect(verdict(rep, 'none')).toEqual([]);
        expect(rep.codes).toEqual([]);
        const w = r.events['runtime.servo'].filter((e) => e.t >= i.t0 && e.payload.active);
        expect(w.map((e) => e.payload.code)).toEqual(['bus.stall']);
        expect(w[0]!.payload.motor).toContain('gripper');
      },
    );
  }

  it(
    ec('EC.P.15', 'so101: kẹp quá nhiệt vẫn fault bus.overheat ≤ 200 ms (miễn chỉ cho OVERLOAD)'),
    async () => {
      const r = await teleop();
      const i = await r.inject({ kind: 'servo_flag', flag: 'overheat', servo: 6 }, 0.5);
      const rep = await r.measure(i);
      expect(verdict(rep, 'hold')).toEqual([]);
      expect(rep.codes[0]).toBe('bus.overheat');
    },
  );
});

describe('EC.P.17: điện áp tụt chỉ cảnh báo (đúng tài liệu)', () => {
  for (const robot of ['so101', 'm1lite'] as const) {
    it(
      ec(
        'EC.P.17',
        `${robot}: bit VOLTAGE giữ nguyên: phiên chạy tiếp, cảnh báo runtime.servo bus.low_voltage`,
      ),
      async () => {
        const r = await teleop(robot);
        const i = await r.inject({ kind: 'servo_flag', flag: 'low_voltage' }, 0.5);
        const rep = await r.measure(i);
        console.info(summary(`EC.P.17 ${robot}`, rep));
        expect(verdict(rep, 'none')).toEqual([]);
        expect(rep.codes).toEqual([]);
        expect(rep.motionWrites).toBeGreaterThan(0);
        const w = r.events['runtime.servo'].filter((e) => e.t >= i.t0 && e.payload.active);
        expect(w.map((e) => e.payload.code)).toEqual(['bus.low_voltage']);
      },
    );
  }
});

describe('EC.P.18: lift kẹt hay chạm cữ khi đang nâng (M1 bản gọn)', () => {
  const variants: { name: string; fault: EcFault; reason: string }[] = [
    // Kẹt cơ khí: lift không đi; servo chỉ bật OVERLOAD sau 1 s (như Protection_Time) nên phải bắt bằng "có lệnh mà
    // không đi".
    { name: 'kẹt (không đi)', fault: { kind: 'lift_stall' }, reason: 'lift_stall' },
    // Servo lift báo OVERLOAD ngay (chạm cữ đã lâu, hay bảo vệ quá tải bật sớm).
    {
      name: 'bit OVERLOAD',
      fault: { kind: 'servo_flag', flag: 'overload', servo: 'lift_axis' },
      reason: 'lift_overload',
    },
  ];
  for (const v of variants) {
    it(
      ec(
        'EC.P.18',
        `lift ${v.name} lúc đang nâng, mọi pha: fault bus.stall (${v.reason}) ≤ 200 ms, lift và đế ngừng lệnh ≤ 200 ms, lift đứng yên, tay giữ lực tới hạn giữ`,
      ),
      async () => {
        const { worst, all } = await worstPhase(async (phase) => {
          const r = await teleop('m1lite');
          r.driveBase({ liftMmPerS: 20 });
          await r.clock.runFor(300);
          // Lift đang thật sự nhận lệnh nâng trước khi chèn.
          expect(
            r.writes.some(
              (w) => `${w.bus}#${w.id}` === r.liftKey() && w.reg === 'goal_vel' && w.value !== 0,
            ),
          ).toBe(true);
          const i = await r.inject(v.fault, phase);
          const rep = await r.measure(i);
          r.stopBase();
          expect(firstError(r, i.t0)).toMatchObject({
            code: 'bus.stall',
            detail: { reason: v.reason, latched: 1 },
          });
          // Tay (không phải lift, bánh) giữ lực tới hạn giữ rồi mới nhận lệnh tắt.
          const nonArm = new Set([...r.wheelKeys(), r.liftKey()]);
          const armOff = r.writes.filter(
            (w) =>
              w.t >= i.t0 && w.reg === 'torque' && w.value === 0 && !nonArm.has(`${w.bus}#${w.id}`),
          );
          expect(armOff.length).toBeGreaterThan(0);
          expect(armOff[0]!.t - i.t0).toBeGreaterThanOrEqual(EC.faultHoldMs - EC.tickMs);
          // Lift đứng yên trên robot ảo.
          const h0 = r.lite.liftHeightMm();
          await r.clock.runFor(500);
          expect(Math.abs(r.lite.liftHeightMm() - h0)).toBeLessThan(0.5);
          return rep;
        });
        console.info(summary(`EC.P.18 ${v.name} (xấu nhất / ${all.length} pha)`, worst));
        for (const rep of all) {
          expect(verdict(rep, 'stop')).toEqual([]);
          expect(rep.detectMs).not.toBeNull();
          expect(rep.detectMs!).toBeLessThanOrEqual(EC.faultDetectMs);
          expect(rep.lastLiftMotionMs ?? 0).toBeLessThanOrEqual(EC.faultStopMs);
          expect(rep.codes[0]).toBe('bus.stall');
          expect(rep.unhandled).toBe(0);
        }
      },
    );
  }
});

describe('EC.P.19: lệnh đế NaN (M1 bản gọn)', () => {
  it(
    ec(
      'EC.P.19',
      'đế đang chạy nhận lệnh NaN, mọi pha: lệnh bị bỏ với runtime.invalid_argument, đế dừng (vận tốc thật 0) trong hạn watchdog đế',
    ),
    async () => {
      const reps: SafeReport[] = [];
      for (const phase of EC.injectPhases) {
        const r = await teleop('m1lite');
        r.driveBase({ base: { x: 0.1, y: 0, theta: 0 } });
        await r.clock.runFor(500);
        expect(r.baseSpeed().linear).toBeGreaterThan(0.05);
        const i = await r.inject({ kind: 'nan_command' }, phase);
        const rejected = r.lastSend!.then(
          () => null,
          (e: unknown) => e,
        );
        const win = 2 * brakeLimitMs(0.1);
        const speed = await r.sample(() => r.baseSpeed(), i.t0, i.t0 + win);
        const rep = r.report(i, win);
        reps.push(rep);
        const err = (await rejected) as { code?: string } | null;
        expect(err?.code).toBe('runtime.invalid_argument');
        expect(firstError(r, i.t0)).toMatchObject({
          code: 'runtime.invalid_argument',
          detail: { field: 'base', action: 'stop' },
        });
        // Goal_Velocity bánh khác 0 cuối cùng và vận tốc thật của đế ảo, trong hạn watchdog đế.
        expect(rep.lastWheelMotionMs ?? 0).toBeLessThanOrEqual(EC.baseWatchdogMs);
        const moving = speed.filter((s) => s.v.linear > 1e-3 || s.v.angular > 1e-2);
        const stopAt = moving.at(-1)?.t ?? 0;
        console.info(
          `EC.P.19 pha ${phase}: bánh Goal_Velocity khác 0 cuối ${rep.lastWheelMotionMs?.toFixed(1) ?? '-'} ms, ` +
            `đế ảo đứng yên từ ${stopAt.toFixed(1)} ms`,
        );
        expect(stopAt).toBeLessThanOrEqual(brakeLimitMs(0.1));
        expect(speed.at(-1)!.v.linear).toBe(0);
        // Tay vẫn teleop: lệnh đế sai không làm dừng phiên.
        expect(rep.detectMs).toBeNull();
        expect(rep.unhandled).toBe(0);
      }
      expect(reps).toHaveLength(EC.injectPhases.length);
    },
  );
});

describe('EC.P.19: lệnh NaN lặp liên tục chỉ báo một lần mỗi cửa sổ', () => {
  it(
    ec(
      'EC.P.19',
      'M1 bản gọn: 20 lệnh NaN trong 1 s: mọi lệnh bị từ chối, runtime.error invalid_argument gộp còn 1',
    ),
    async () => {
      const r = await teleop('m1lite');
      const t0 = r.clock.now();
      const results: unknown[] = [];
      for (let k = 0; k < 20; k++) {
        results.push(
          await r.send({ base: { x: Number.NaN, y: 0, theta: 0 } }).then(
            () => null,
            (e: unknown) => (e as { code?: string }).code,
          ),
        );
        await r.clock.runFor(40);
      }
      expect(results.every((c) => c === 'runtime.invalid_argument')).toBe(true);
      const errs = r.events['runtime.error'].filter(
        (e) => e.t >= t0 && e.payload.code === 'runtime.invalid_argument',
      );
      expect(errs).toHaveLength(1);
      expect(errs[0]!.payload.detail).toMatchObject({ action: 'stop', field: 'base' });
    },
  );
});

describe('EC.P.20: worker treo khi đế đang chạy (đánh giá, điều kiện mở R-5)', () => {
  it(
    ec(
      'EC.P.20',
      'worker treo 1 s: trong lúc treo đế giữ Goal_Velocity cuối (giới hạn đã biết, R-5); tỉnh lại thì fault ngay và đế về 0 trong hạn watchdog đế',
    ),
    async () => {
      const r = await teleop('m1lite');
      r.driveBase({ base: { x: 0.1, y: 0, theta: 0 } });
      await r.clock.runFor(500);
      const stallMs = 1_000;
      const v0 = r.baseSpeed().linear;
      const p0 = r.lite.basePose();
      const i = await r.inject({ kind: 'worker_stall', ms: stallMs }, 0.5);
      // Robot ảo không treo: lúc runtime tỉnh lại (t0 + stallMs) đế đã chạy trọn thời gian treo với lệnh cuối.
      const p1 = r.lite.basePose();
      const drift = Math.hypot(p1.x - p0.x, p1.y - p0.y);
      const win = stallMs + 2 * brakeLimitMs(v0);
      const speed = await r.sample(() => r.baseSpeed(), i.t0, i.t0 + win);
      const rep = r.report(i, win);
      r.stopBase();
      const moving = speed.filter((s) => s.v.linear > 1e-3);
      const stopAt = moving.at(-1)?.t ?? 0;
      console.info(
        `${summary('EC.P.20', rep)}; đế ${v0.toFixed(3)} m/s chạy tiếp ${drift.toFixed(3)} m trong ${stallMs} ms treo, ` +
          `đứng yên từ ${stopAt.toFixed(1)} ms`,
      );
      // Giới hạn đã biết: không phần mềm nào trong worker chạy được khi worker treo.
      expect(drift).toBeGreaterThan(0.5 * v0 * (stallMs / 1000));
      // Tỉnh lại: fault ở tick đầu tiên, đế về 0 trong hạn watchdog đế tính từ lúc tỉnh.
      expect(rep.detectMs).not.toBeNull();
      expect(rep.detectMs!).toBeLessThanOrEqual(stallMs + EC.faultDetectMs);
      expect(rep.lastWheelMotionMs ?? 0).toBeLessThanOrEqual(stallMs + EC.baseWatchdogMs);
      expect(stopAt).toBeLessThanOrEqual(stallMs + brakeLimitMs(v0));
      expect(rep.unhandled).toBe(0);
    },
  );
});
