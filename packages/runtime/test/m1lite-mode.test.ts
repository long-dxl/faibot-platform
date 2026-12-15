// SPDX-License-Identifier: Apache-2.0
// Hai chế độ của Faibot M1 bản gọn ở runtime (docs/M1-LITE-lerobot.md mục 1.3): control.worker đăng ký trạm bàn
// (`faibot_m1_lite_tram_ban`, 12 khớp) trên robot ảo trạm bàn; teleop jog tay không leader; lift không chặn ghi vì không
// có lift (meta 12 chiều: src/worker/meta.test.ts); chọn sai chế độ thì `hal.config_mismatch` kèm `suggested_mode`, hai chiều.
import type { ContractError } from '@faibotic/contracts';
import { M1_LITE_TRAM_BAN_FEATURES } from '@faibotic/hal';
import { describe, expect, it } from 'vitest';
import { toContractError, VirtualClock } from '../src/index.ts';
import { BasicRig, createControlRuntime, m1LiteModeOfType } from '../src/worker/index.ts';

const TB = 'faibot_m1_lite_tram_ban';
const BUSES = { left: { kind: 'fake' as const }, right: { kind: 'fake' as const } };

function setup(fixed?: 'single' | 'tram_ban') {
  const clock = new VirtualClock();
  const rig = new BasicRig({
    clock: { now: () => clock.now(), sleep: (ms) => clock.sleepUntil(clock.now() + ms) },
    ...(fixed ? { m1Lite: { follower: { layout: fixed } } } : {}),
  });
  const rt = createControlRuntime({ clock, rig, emit: () => undefined });
  return { clock, rig, rt };
}

async function err(p: Promise<unknown>, clock: VirtualClock): Promise<ContractError> {
  try {
    await clock.drive(p);
  } catch (e) {
    return toContractError(e);
  }
  throw new Error('không ném');
}

describe('m1lite.mode.runtime: trạm bàn qua control.worker', () => {
  it('mode.rt.type: loại plugin → chế độ', () => {
    expect(m1LiteModeOfType(TB)).toBe('tram_ban');
    expect(m1LiteModeOfType('faibot_m1_lite')).toBe('di_dong');
    expect(m1LiteModeOfType('so101_follower')).toBeNull();
  });

  it('mode.rt.flow: kết nối trạm bàn trên robot ảo trạm bàn, calibration mẫu, teleop jog tay 2 s; 12 khoá, không đế/lift, ghi không bị lift chặn', async () => {
    const s = setup();
    await s.clock.drive(s.rt.connect({ role: 'follower', type: TB, buses: BUSES }));
    await s.clock.drive(s.rt.simPresetCalibration('follower'));
    const d = await s.rt.describeArm('follower');
    expect(d?.type).toBe(TB);
    expect(d?.joints.map((j) => j.key ?? `${j.name}.pos`)).toStrictEqual(M1_LITE_TRAM_BAN_FEATURES);
    expect(d?.capabilities.base).toBeUndefined();
    expect(d?.capabilities.lift).toBeUndefined();
    expect(d?.auxServos).toEqual([]);
    // robot ảo của chế độ trạm bàn không có bánh, lift
    expect(s.rig.m1Lite('follower', 'tram_ban').mobile).toBe(false);
    // bộ cơ bản không leader: 12 khớp tay đều lái bằng jog
    const motion = d!.joints.map((j) => j.name);
    await s.clock.drive(
      s.rt.startTeleop({
        map: { leaderType: 'so101_leader', followerType: TB, rules: [], motion },
        fps: 30,
      }),
    );
    let seq = 0;
    for (let t = 0; t < 2000; t += 50) {
      await s.clock.drive(
        s.rt.setMotionCommand({
          source: 'keyboard',
          seq: seq++,
          t: s.clock.timeOrigin + s.clock.now(),
          ttlMs: 200,
          deadman: true,
          joints: { 'arm_left_gripper.pos': 10 },
        }),
      );
      await s.clock.runFor(50);
    }
    const m = await s.clock.drive(s.rt.getMotion());
    expect(m.lift).not.toBe('not_homed');
    expect(m.lift).not.toBe('homing');
    await s.clock.drive(s.rt.stop());
    await s.clock.drive(s.rt.disconnect('follower'));
  });

  it('mode.rt.mismatch: trạm bàn trên robot di động → suggested_mode di_dong; robot di động trên trạm bàn → suggested_mode tram_ban', async () => {
    const a = setup('single');
    const e1 = await err(a.rt.connect({ role: 'follower', type: TB, buses: BUSES }), a.clock);
    expect(e1).toMatchObject({
      code: 'hal.config_mismatch',
      detail: { mode: 'tram_ban', suggested_mode: 'di_dong' },
    });
    expect(await a.rt.getArm('follower')).toBeNull();
    const b = setup('tram_ban');
    const e2 = await err(
      b.rt.connect({ role: 'follower', type: 'faibot_m1_lite', buses: BUSES }),
      b.clock,
    );
    expect(e2).toMatchObject({
      code: 'hal.config_mismatch',
      detail: { mode: 'di_dong', suggested_mode: 'tram_ban' },
    });
  });
});
