// SPDX-License-Identifier: Apache-2.0
// Phần C5 rollout của bản giả theo ngữ nghĩa `RuntimeRolloutApi` (PLAN 3.12 mục 1): nạp đủ pha, chỉ khi idle,
// revision phải là commit, model khác thì policy.busy; startRollout từ idle, cần follower; hàng đợi có cụm;
// dừng, dừng khẩn đóng lượt; bị từ chối thì không bật torque. `rolloutOf` của control-host cho runtime chưa
// có phần rollout.
import type { PolicySpec } from '@faibotic/contracts';
import { describe, expect, it } from 'vitest';
import { rolloutOf } from './control-host.ts';
import { FakeRuntime } from './fake-runtime.ts';
import type { ControlEvents } from './session.ts';

const SHA = 'e'.repeat(40);
const NAMES = [
  'shoulder_pan',
  'shoulder_lift',
  'elbow_flex',
  'wrist_flex',
  'wrist_roll',
  'gripper',
].map((m) => `${m}.pos`);
const SPEC: PolicySpec = {
  policyType: 'act',
  stateNames: NAMES,
  actionNames: NAMES,
  cameras: [],
  chunkSize: 20,
  nActionSteps: 20,
  fps: 30,
  needsTask: false,
};

function rig(spec: PolicySpec | null = SPEC) {
  let t = 1_000_000;
  const fns: (() => void)[] = [];
  const events: { event: keyof ControlEvents; payload: unknown }[] = [];
  const rt = new FakeRuntime(
    (event, payload) => events.push({ event, payload }),
    {
      now: () => t,
      every: (_ms, fn) => {
        fns.push(fn);
        return () => {
          const i = fns.indexOf(fn);
          if (i >= 0) fns.splice(i, 1);
        };
      },
    },
    {},
    () =>
      spec === null ? Promise.reject(new Error('không có trong cache')) : Promise.resolve(spec),
  );
  const advance = async (ms: number) => {
    for (let i = 0; i < Math.round(ms / (1000 / 30)); i++) {
      t += 1000 / 30;
      for (const f of [...fns]) f();
      await Promise.resolve();
    }
  };
  /** Chạy hẹn giờ tới khi promise xong. */
  const settle = async <T>(p: Promise<T>): Promise<T> => {
    let done = false;
    const out = p.finally(() => (done = true));
    for (let i = 0; i < 200 && !done; i++) await advance(50);
    return out;
  };
  return { rt, events, advance, settle };
}

const follower = {
  role: 'follower' as const,
  type: 'so101_follower',
  buses: { main: { kind: 'fake' as const } },
};

describe('FakeRuntime: rollout (C5 bản giả)', () => {
  it('nạp đủ pha session → warmup → self_test → ready, phát runtime.policy', async () => {
    const r = rig();
    const st = await r.settle(r.rt.loadPolicy({ repo: 'lab/act', revision: SHA }));
    expect(st.phase).toBe('ready');
    expect(st.spec?.chunkSize).toBe(20);
    const phases = r.events
      .filter((e) => e.event === 'runtime.policy')
      .map((e) => (e.payload as { phase: string }).phase);
    expect(phases).toEqual(['session', 'warmup', 'self_test', 'ready']);
    // Cùng repo, commit: trả lại trạng thái cũ; model khác: policy.busy.
    expect((await r.rt.loadPolicy({ repo: 'lab/act', revision: SHA })).phase).toBe('ready');
    await expect(r.rt.loadPolicy({ repo: 'lab/khac', revision: SHA })).rejects.toMatchObject({
      code: 'policy.busy',
    });
    await r.rt.unloadPolicy();
    expect((await r.rt.getPolicy()).phase).toBe('empty');
  });

  it('revision không phải commit, chưa có trong cache: từ chối có mã', async () => {
    await expect(rig().rt.loadPolicy({ repo: 'lab/act', revision: 'main' })).rejects.toMatchObject({
      code: 'runtime.invalid_argument',
    });
    const r = rig(null);
    await expect(
      r.settle(r.rt.loadPolicy({ repo: 'lab/act', revision: SHA })),
    ).rejects.toBeDefined();
    expect((await r.rt.getPolicy()).phase).toBe('failed');
  });

  it('startRollout: chưa nạp thì policy.not_loaded; chưa có follower thì không vào rollout', async () => {
    const r = rig();
    await expect(async () => r.rt.startRollout({})).rejects.toMatchObject({
      code: 'policy.not_loaded',
    });
    await r.settle(r.rt.loadPolicy({ repo: 'lab/act', revision: SHA }));
    await expect(async () => r.rt.startRollout({})).rejects.toMatchObject({
      code: 'runtime.invalid_state',
    });
    expect(await r.rt.getState()).toBe('idle');
    expect(await r.rt.getRollout()).toBeNull();
  });

  it('chạy: priming rồi running, hàng đợi có cụm, không cạn; dừng và dừng khẩn đóng lượt', async () => {
    const r = rig();
    await r.rt.connect(follower);
    await r.rt.simPresetCalibration('follower');
    await r.settle(r.rt.loadPolicy({ repo: 'lab/act', revision: SHA }));
    const s0 = await r.rt.startRollout({});
    expect(s0.phase).toBe('priming');
    expect(await r.rt.getState()).toBe('rollout');
    expect((await r.rt.getArm('follower'))?.torque).toBe(true);
    await r.advance(3000);
    const s1 = await r.rt.getRollout();
    expect(s1?.phase).toBe('running');
    expect(s1?.chunks).toBeGreaterThan(1);
    expect(s1?.minQueue).toBeGreaterThanOrEqual(1);
    expect(s1?.starvedTicks).toBe(0);
    // Không nạp model khác hay gỡ model khi đang chạy.
    await expect(r.rt.unloadPolicy()).rejects.toMatchObject({ code: 'runtime.busy' });
    await r.rt.stop();
    expect(await r.rt.getState()).toBe('idle');
    expect((await r.rt.getRollout())?.phase).toBe('closed');

    await r.rt.startRollout({});
    await r.advance(500);
    void r.rt.estop();
    await r.advance(500);
    expect(await r.rt.getState()).toBe('estopped');
    expect((await r.rt.getRollout())?.phase).toBe('closed');
    expect((await r.rt.getArm('follower'))?.torque).toBe(false);
  });
});

describe('rolloutOf', () => {
  it('runtime chưa có phần rollout: nạp và chạy bị từ chối policy.not_loaded, getPolicy empty', async () => {
    const r = rolloutOf({ startRollout: () => Promise.resolve() });
    await expect(r.loadPolicy({ repo: 'a/b', revision: SHA })).rejects.toMatchObject({
      code: 'policy.not_loaded',
    });
    await expect(r.startRollout({})).rejects.toMatchObject({ code: 'policy.not_loaded' });
    expect((await r.getPolicy()).phase).toBe('empty');
    expect(await r.getRollout()).toBeNull();
  });
});
