// SPDX-License-Identifier: Apache-2.0
// T5.4: FakePolicyRuntime qua test hợp đồng PolicyRuntime; cùng seed cho cùng chuỗi action.
import { describe, expect, it } from 'vitest';
import type { PolicySpec } from '../contracts.ts';
import { describePolicyRuntimeContract, makeObservation } from '../testing/policy-contract.ts';
import { FakePolicyRuntime } from './fake-policy.ts';

const SO101 = [
  'shoulder_pan.pos',
  'shoulder_lift.pos',
  'elbow_flex.pos',
  'wrist_flex.pos',
  'wrist_roll.pos',
  'gripper.pos',
];
const spec: PolicySpec = {
  policyType: 'act',
  stateNames: SO101,
  actionNames: SO101,
  cameras: [{ name: 'front', width: 32, height: 24 }],
  chunkSize: 20,
  nActionSteps: 10,
  fps: 30,
  needsTask: false,
};

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

describePolicyRuntimeContract(
  'FakePolicyRuntime',
  () => new FakePolicyRuntime({ spec, seed: 7, latencyMs: 1, sleep }),
);

async function actions(seed: number, calls: number): Promise<Float32Array[]> {
  const p = new FakePolicyRuntime({ spec, seed });
  await p.load();
  const out: Float32Array[] = [];
  for (let k = 0; k < calls; k++)
    out.push((await p.infer(makeObservation(spec, k * 10, 1))).actions);
  return out;
}

describe('FakePolicyRuntime', () => {
  it('cùng seed cùng chuỗi; khác seed khác chuỗi', async () => {
    expect(await actions(1, 3)).toEqual(await actions(1, 3));
    expect(await actions(1, 1)).not.toEqual(await actions(2, 1));
  });

  it('bắt đầu sát vị trí hiện tại và nối liền giữa hai cụm', async () => {
    const p = new FakePolicyRuntime({ spec, seed: 3, maxAmplitude: 10, maxFrequencyHz: 0.5 });
    await p.load();
    const obs = makeObservation(spec, 0, 9);
    const a = await p.infer(obs);
    const b = await p.infer(makeObservation(spec, 10, 9));
    const dim = spec.actionNames.length;
    for (let j = 0; j < dim; j++) {
      // Một bước 1/30 s với biên độ ≤ 10 và tần số ≤ 0,5 Hz đi tối đa 2π·0,5·10/30 ≈ 1,05.
      expect(Math.abs((a.actions[j] ?? 0) - (obs.state[j] ?? 0))).toBeLessThan(1.1);
      // Cụm sau bắt đầu đúng chỗ cụm trước ở bước nActionSteps.
      expect(b.actions[j]).toBeCloseTo(a.actions[10 * dim + j] ?? NaN, 5);
    }
  });

  it('reset: episode mới lấy vị trí mới làm gốc, lặp lại cùng quỹ đạo tương đối', async () => {
    const p = new FakePolicyRuntime({ spec, seed: 3 });
    await p.load();
    const o1 = makeObservation(spec, 0, 1);
    const a = await p.infer(o1);
    await p.reset();
    const o2 = makeObservation(spec, 0, 2);
    const b = await p.infer(o2);
    const dim = spec.actionNames.length;
    for (let i = 0; i < a.actions.length; i++) {
      const j = i % dim;
      expect((b.actions[i] ?? 0) - (o2.state[j] ?? 0)).toBeCloseTo(
        (a.actions[i] ?? 0) - (o1.state[j] ?? 0),
        3,
      );
    }
  });

  it('kẹp theo biên khớp', async () => {
    const limits = SO101.map(() => [-1, 1] as const);
    const p = new FakePolicyRuntime({ spec, seed: 4, maxAmplitude: 50, limits });
    await p.load();
    const c = await p.infer(makeObservation(spec, 0, 1));
    expect(c.actions.every((v) => v >= -1 && v <= 1)).toBe(true);
  });

  it('policy cần task: thiếu task thì shape_mismatch', async () => {
    const p = new FakePolicyRuntime({ spec: { ...spec, needsTask: true }, seed: 1 });
    const s = await p.load();
    const { task: _task, ...noTask } = makeObservation(s, 0, 1);
    await expect(p.infer(noTask)).rejects.toMatchObject({ code: 'policy.shape_mismatch' });
    await expect(p.infer(makeObservation(s, 0, 1))).resolves.toMatchObject({ tick: 0 });
  });
});
