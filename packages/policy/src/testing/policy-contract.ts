// SPDX-License-Identifier: Apache-2.0
// Test hợp đồng `PolicyRuntime` (C11, T5.4): mọi cài đặt (giả, ONNX, bridge) chạy cùng bộ test này.
import { describe, expect, it } from 'vitest';
import type { Observation, PolicyRuntime, PolicySpec } from '../contracts.ts';
import { PolicyError } from '../errors.ts';
import { mulberry32 } from '../fake/fake-policy.ts';
import type { TinyLinkedPolicy } from './tiny.ts';
import type { PolicyLinkOptions } from '../link/client.ts';

export type { TinyLinkedPolicy } from './tiny.ts';

/**
 * Model tí hon `tools/export-onnx/tiny/tiny-act.onnx` (chữ ký ACT) qua đúng đường của Studio: Cache Storage →
 * policy.worker → cổng policy → `PolicyLinkRuntime`; ORT chạy EP wasm. Chỉ chạy trong Node (đọc file, ORT);
 * nạp lười để điểm vào này vẫn nhập được ở nơi khác.
 */
export async function tinyLinkedPolicy(
  options: Partial<Omit<PolicyLinkOptions, 'repo' | 'revision'>> = {},
): Promise<TinyLinkedPolicy> {
  const m = await import('./tiny.ts');
  return m.tinyLinkedPolicy(options);
}

/** Chữ ký của model tí hon (6 khớp SO-101, 2 camera 640x480, cụm 100, 30 fps). Chỉ chạy trong Node. */
export async function tinyPolicySpec(): Promise<PolicySpec> {
  const m = await import('./tiny.ts');
  return m.tinySpec;
}

/** Quan sát giả đúng chữ ký, sinh xác định từ `seed`. */
export function makeObservation(spec: PolicySpec, tick: number, seed: number): Observation {
  const rnd = mulberry32(seed * 7919 + tick);
  const state = new Float32Array(spec.stateNames.length);
  for (let i = 0; i < state.length; i++) state[i] = (rnd() - 0.5) * 60;
  const images: Record<string, { width: number; height: number; data: Uint8Array }> = {};
  for (const c of spec.cameras) {
    const data = new Uint8Array(c.width * c.height * 3);
    const v = Math.floor(rnd() * 256);
    data.fill(v);
    images[c.name] = { width: c.width, height: c.height, data };
  }
  return {
    tick,
    tMs: tick * (1000 / spec.fps),
    state,
    images,
    ...(spec.needsTask ? { task: 'gắp khối' } : {}),
  };
}

async function errorCode(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(PolicyError);
    return (e as PolicyError).code;
  }
  return 'không lỗi';
}

/** Chạy bộ test hợp đồng cho một cài đặt. `make` tạo đối tượng mới, cùng cấu hình (cùng seed). */
export function describePolicyRuntimeContract(name: string, make: () => PolicyRuntime): void {
  describe(`hợp đồng PolicyRuntime: ${name}`, () => {
    it('spec() null trước load; load trả chữ ký, gọi lại trả chữ ký cũ', async () => {
      const p = make();
      expect(p.spec()).toBeNull();
      const s = await p.load();
      expect(await p.load()).toEqual(s);
      expect(p.spec()).toEqual(s);
      expect(s.nActionSteps).toBeLessThanOrEqual(s.chunkSize);
      expect(s.actionNames.length).toBeGreaterThan(0);
      await p.dispose();
    });

    it('infer trước load: policy.not_loaded', async () => {
      const p = make();
      expect(
        await errorCode(p.infer({ tick: 0, tMs: 0, state: new Float32Array(), images: {} })),
      ).toBe('policy.not_loaded');
      await p.dispose();
    });

    it('cụm đúng chiều, đúng tick, hữu hạn', async () => {
      const p = make();
      const s = await p.load();
      const c = await p.infer(makeObservation(s, 42, 1));
      expect(c.tick).toBe(42);
      expect(c.actionDim).toBe(s.actionNames.length);
      expect(c.steps).toBe(s.chunkSize);
      expect(c.actions).toBeInstanceOf(Float32Array);
      expect(c.actions.length).toBe(c.steps * c.actionDim);
      expect(c.actions.every((v) => Number.isFinite(v))).toBe(true);
      expect(c.inferenceMs).toBeGreaterThanOrEqual(0);
      await p.dispose();
    });

    it('cùng cấu hình và cùng chuỗi quan sát → cùng chuỗi action', async () => {
      const run = async (): Promise<number[]> => {
        const p = make();
        const s = await p.load();
        const out: number[] = [];
        for (let k = 0; k < 3; k++)
          out.push(...(await p.infer(makeObservation(s, k * s.nActionSteps, 5))).actions);
        await p.reset();
        out.push(...(await p.infer(makeObservation(s, 0, 6))).actions);
        await p.dispose();
        return out;
      };
      expect(await run()).toEqual(await run());
    });

    it('quan sát sai chiều: policy.shape_mismatch', async () => {
      const p = make();
      const s = await p.load();
      const ok = makeObservation(s, 0, 1);
      const shortState = { ...ok, state: new Float32Array(s.stateNames.length + 1) };
      expect(await errorCode(p.infer(shortState))).toBe('policy.shape_mismatch');
      if (s.cameras.length > 0) {
        expect(await errorCode(p.infer({ ...ok, images: {} }))).toBe('policy.shape_mismatch');
      }
      await p.dispose();
    });

    it('gọi chồng: policy.busy', async () => {
      const p = make();
      const s = await p.load();
      const first = p.infer(makeObservation(s, 0, 1));
      const second = errorCode(p.infer(makeObservation(s, 1, 1)));
      await first;
      expect(await second).toBe('policy.busy');
      await p.dispose();
    });

    it('signal đã huỷ: policy.aborted', async () => {
      const p = make();
      const s = await p.load();
      const ctl = new AbortController();
      ctl.abort();
      expect(await errorCode(p.infer(makeObservation(s, 0, 1), ctl.signal))).toBe('policy.aborted');
      await p.dispose();
    });

    it('reset trả Promise; dispose rồi thì policy.disposed; dispose hai lần không lỗi', async () => {
      const p = make();
      const s = await p.load();
      await expect(p.reset()).resolves.toBeUndefined();
      await p.dispose();
      await p.dispose();
      expect(p.spec()).toBeNull();
      expect(await errorCode(p.infer(makeObservation(s, 0, 1)))).toBe('policy.disposed');
    });
  });
}
