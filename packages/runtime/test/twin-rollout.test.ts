// SPDX-License-Identifier: Apache-2.0
// T5.2 (WP-504): rollout 5 phút trên twin (VirtualRig ↔ VirtualStsBus ↔ StsBus ↔ HAL SO-101 ↔ runtime), đồng
// hồ ảo: 0 lệnh vượt biên (Goal_Position ghi xuống servo nằm trong [Min, Max]_Position_Limit, bước ≤ giới hạn),
// hàng đợi action ≥ 1 ở mọi tick. Chạy bằng policy giả (T5.4) và bằng ACT ONNX tí hon qua đúng đường của Studio
// (Cache Storage → policy.worker → cổng policy → `PolicyLinkRuntime`), ORT chạy EP wasm vì máy test không có
// GPU (thời gian WebGPU chỉ đo trên Mac). Thêm: quá nhiệt và dừng khẩn giữa rollout.
import type { PolicyCameraSpec, PolicyRuntime, RolloutStatus } from '@faibotic/contracts';
import { FakePolicyRuntime } from '@faibotic/policy';
import { tinyLinkedPolicy, tinyPolicySpec } from '@faibotic/policy/testing';
import { describe, expect, it } from 'vitest';
import type { VirtualClock } from '../src/index.ts';
import type { RolloutImageSource } from '../src/rollout/index.ts';
import type { ControlRuntimeApi } from '../src/worker/index.ts';
import { checkGoals, connectTwin, torques, twin, type Twin } from './twin-rig.ts';

const FIVE_MIN = 5 * 60_000;
const tinySpec = await tinyPolicySpec();

/** Camera giả: mỗi lần một khung RGB8 mới đúng cỡ (bộ nhớ đi qua cổng bằng transfer). */
const fakeCamera: RolloutImageSource = (req) =>
  Promise.resolve(
    Object.fromEntries(
      req.cameras.map((c: PolicyCameraSpec) => {
        const data = new Uint8Array(c.width * c.height * 3);
        data.fill(96 + (req.tick % 64));
        return [c.name, { width: c.width, height: c.height, data }];
      }),
    ),
  );

function fakePolicy(clock: VirtualClock, o: { seed: number; maxAmplitude?: number }) {
  return new FakePolicyRuntime({
    spec: tinySpec,
    seed: o.seed,
    ...(o.maxAmplitude === undefined ? {} : { maxAmplitude: o.maxAmplitude }),
    latencyMs: 60,
    now: () => clock.now(),
    sleep: (ms, signal) =>
      new Promise<void>((resolve, reject) => {
        signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
        void clock.sleepUntil(clock.now() + ms).then(resolve);
      }),
  });
}

const api = (s: Twin) => s.rt as ControlRuntimeApi;

async function rollout(s: Twin, policy: PolicyRuntime): Promise<void> {
  // Nạp trước theo đồng hồ thật (ORT mở phiên, tự đo); `startPolicyRollout` gọi lại `load` và nhận chữ ký cũ.
  await policy.load();
  await connectTwin(s);
  await s.clock.drive(api(s).startPolicyRollout({ policy, images: fakeCamera }));
  expect(await s.rt.getState()).toBe('rollout');
}

function report(label: string, st: RolloutStatus, goals: ReturnType<typeof checkGoals>): void {
  console.info(
    `T5.2 ${label}: tick ${st.tick}, action ${st.actionTicks}, giữ chờ cụm đầu ${st.primingTicks}, cạn ${st.starvedTicks}, ` +
      `hàng đợi nhỏ nhất ${st.minQueue}, cụm ${st.chunks}, bước bỏ ${st.droppedSteps}, lỗi ${st.failures}, ` +
      `ngưỡng xin ${st.lowWaterSteps}, p95 xin cụm ${st.inferP95Ms?.toFixed(1)} ms (đồng hồ ảo); ` +
      `goal ngoài biên ${goals.out}, bước vượt ${goals.over}, bước lớn nhất ${goals.maxStep}`,
  );
}

/** Nghiệm thu T5.2 trên một lượt đã chạy xong `ms`. */
async function expectT52(s: Twin, ms: number, label: string): Promise<void> {
  const st = (await api(s).getRollout())!;
  const goals = checkGoals(s);
  report(label, st, goals);
  expect(s.events['runtime.state'].map((e) => e.payload.state)).not.toContain('fault');
  expect(st.phase).toBe('running');
  expect(st.failures).toBe(0);
  expect(st.starvedTicks).toBe(0);
  expect(st.minQueue).toBeGreaterThanOrEqual(1);
  // Mọi tick đều có lệnh (từ hàng đợi, hoặc giữ vị trí lúc chờ cụm đầu).
  expect(st.actionTicks + st.primingTicks).toBeGreaterThanOrEqual(Math.floor((ms * 30) / 1000) - 2);
  expect(s.goals.length).toBeGreaterThan(0);
  expect(goals.out).toBe(0);
  expect(goals.over).toBe(0);
}

describe('T5.2 rollout 5 phút trên twin', () => {
  it('T5.2.fake policy giả (T5.4): 0 lệnh vượt biên, hàng đợi ≥ 1 mọi tick', async () => {
    const s = twin({ seed: 3 });
    await rollout(s, fakePolicy(s.clock, { seed: 11 }));
    await s.clock.runFor(FIVE_MIN);
    await expectT52(s, FIVE_MIN, 'policy giả');
    await s.clock.drive(s.rt.stop());
    expect(await s.rt.getState()).toBe('idle');
  }, 600_000);

  it('T5.2.onnx ACT ONNX tí hon qua cổng policy (ORT wasm): 0 lệnh vượt biên, hàng đợi ≥ 1 mọi tick', async () => {
    const s = twin({ seed: 4 });
    const linked = await tinyLinkedPolicy();
    try {
      await rollout(s, linked.policy);
      await s.clock.runFor(FIVE_MIN);
      await expectT52(s, FIVE_MIN, 'ONNX tí hon');
      await s.clock.drive(s.rt.stop());
    } finally {
      await linked.policy.dispose();
      linked.close();
    }
  }, 600_000);

  it('T5.2.clamp policy đòi biên độ vượt dải khớp: lớp an toàn kẹp, 0 goal ngoài biên, bước ≤ giới hạn', async () => {
    const s = twin({ seed: 5 });
    await rollout(s, fakePolicy(s.clock, { seed: 12, maxAmplitude: 400 }));
    await s.clock.runFor(30_000);
    const goals = checkGoals(s);
    expect(goals.out).toBe(0);
    expect(goals.over).toBe(0);
    expect(await s.rt.getState()).toBe('rollout');
  }, 120_000);
});

describe('an toàn giữa rollout trên twin', () => {
  it('follower quá nhiệt kéo dài (WP-210): fault bus.overheat, lượt rollout đóng', async () => {
    const s = twin({ seed: 6 });
    await rollout(s, fakePolicy(s.clock, { seed: 13 }));
    await s.clock.runFor(2_000);
    await s.clock.drive(s.rt.simFault({ role: 'follower', fault: 'overheat' }));
    await s.clock.runFor(2_000);
    const fault = s.events['runtime.state'].find((e) => e.payload.state === 'fault');
    expect(fault?.payload.error?.code).toBe('bus.overheat');
    expect((await api(s).getRollout())!.phase).toBe('closed');
  }, 60_000);

  it('dừng khẩn giữa rollout ONNX: torque tắt ở mọi servo, lượt đóng; sau reset cổng policy dùng lại được', async () => {
    const s = twin({ seed: 7 });
    const linked = await tinyLinkedPolicy();
    try {
      await rollout(s, linked.policy);
      await s.clock.runFor(3_000);
      await s.clock.drive(s.rt.estop());
      expect(await s.rt.getState()).toBe('estopped');
      expect(torques(s, 'follower')).toEqual([0, 0, 0, 0, 0, 0]);
      expect((await api(s).getRollout())!.phase).toBe('closed');
      // Cổng còn dùng được: lần sau vẫn nạp và chạy (sau reset).
      await s.clock.drive(s.rt.reset());
      await s.clock.drive(api(s).startPolicyRollout({ policy: linked.policy, images: fakeCamera }));
      await s.clock.runFor(2_000);
      expect((await api(s).getRollout())!.phase).toBe('running');
    } finally {
      await linked.policy.dispose();
      linked.close();
    }
  }, 120_000);
});
