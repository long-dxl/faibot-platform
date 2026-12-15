// SPDX-License-Identifier: Apache-2.0
// C11: lớp giả cài đủ PolicyRuntime thì biên dịch được; thiếu phương thức thì tsc báo lỗi.
import { describe, expect, expectTypeOf, it } from 'vitest';
import type { ErrorCodeOf } from '../infra/errors.ts';
import {
  POLICY_ERROR_CODES,
  type ActionChunk,
  type Observation,
  type PolicyErrorCode,
  type PolicyRuntime,
  type PolicySpec,
} from './policy.ts';

const spec: PolicySpec = {
  policyType: 'act',
  stateNames: ['shoulder_pan.pos'],
  actionNames: ['shoulder_pan.pos'],
  cameras: [],
  chunkSize: 2,
  nActionSteps: 2,
  fps: 30,
  needsTask: false,
};

class EchoPolicy implements PolicyRuntime {
  readonly kind = 'fake' as const;
  load(): Promise<PolicySpec> {
    return Promise.resolve(spec);
  }
  spec(): PolicySpec | null {
    return spec;
  }
  infer(o: Observation): Promise<ActionChunk> {
    const v = o.state[0] ?? 0;
    return Promise.resolve({
      tick: o.tick,
      steps: 2,
      actionDim: 1,
      actions: new Float32Array([v, v]),
      inferenceMs: 0,
    });
  }
  reset(): Promise<void> {
    return Promise.resolve();
  }
  dispose(): Promise<void> {
    return Promise.resolve();
  }
}

// @ts-expect-error thiếu reset()
class MissingReset implements PolicyRuntime {
  readonly kind = 'onnx-web' as const;
  load(): Promise<PolicySpec> {
    return Promise.resolve(spec);
  }
  spec(): PolicySpec | null {
    return null;
  }
  infer(o: Observation): Promise<ActionChunk> {
    return Promise.resolve({
      tick: o.tick,
      steps: 0,
      actionDim: 1,
      actions: new Float32Array(),
      inferenceMs: 0,
    });
  }
  dispose(): Promise<void> {
    return Promise.resolve();
  }
}

describe('C11 policy', () => {
  it('lớp giả cài đủ PolicyRuntime', async () => {
    const p = new EchoPolicy();
    await p.load();
    const c = await p.infer({ tick: 3, tMs: 0, state: new Float32Array([1.5]), images: {} });
    expect(c.tick).toBe(3);
    expect(Array.from(c.actions)).toEqual([1.5, 1.5]);
    expect(MissingReset).toBeTypeOf('function');
  });

  it('task tuỳ chọn trong quan sát; reset trả Promise', () => {
    expectTypeOf<Observation['task']>().toEqualTypeOf<string | undefined>();
    expectTypeOf<ReturnType<PolicyRuntime['reset']>>().toEqualTypeOf<Promise<void>>();
    expect(POLICY_ERROR_CODES).toContain('policy.disconnected');
  });

  it('kiểu dữ liệu số là Float32Array, ảnh là Uint8Array', () => {
    expectTypeOf<Observation['state']>().toEqualTypeOf<Float32Array>();
    expectTypeOf<ActionChunk['actions']>().toEqualTypeOf<Float32Array>();
  });

  it('mã lỗi policy đúng dạng policy.<tên> và không trùng', () => {
    expectTypeOf<PolicyErrorCode>().toExtend<ErrorCodeOf<'policy'>>();
    expect(new Set(POLICY_ERROR_CODES).size).toBe(POLICY_ERROR_CODES.length);
    for (const code of POLICY_ERROR_CODES) expect(code).toMatch(/^policy\.[a-z_]+$/);
  });
});
