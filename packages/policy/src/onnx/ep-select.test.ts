// SPDX-License-Identifier: Apache-2.0
// WP-503, ADR 0013 (T5.5a–c): dò GPU, chọn EP (WebGPU hay wasm), tự đo theo ngưỡng chu kỳ cụm. Máy ảo không có GPU
// nên phần WebGPU chạy bằng module ORT giả; phần wasm chạy ORT thật trên `tiny-act.onnx` trong Node.
import * as ort from 'onnxruntime-web';
import { describe, expect, it, vi } from 'vitest';
import type { ActionChunk, Observation, PolicyRuntime, PolicySpec } from '../contracts.ts';
import { PolicyError } from '../errors.ts';
import {
  MemCaches,
  REPO,
  SHA_A,
  codeOf,
  fakeHub,
  ortOnWasm,
  tinyFiles,
  tinyModel,
  tinySpec,
} from '../testing/fakes.ts';
import { openBrowserPolicy } from '../worker/open.ts';
import { policyOpener } from '../worker/opener.ts';
import { createOrtBackend, type OrtModule } from './backend.ts';
import { downloadModelToCache } from './model-cache.ts';
import { OnnxPolicyRuntime } from './onnx-policy.ts';
import { ortWebBackend } from './ort-web.ts';
import {
  chunkCycleThresholdMs,
  chunkInferTimeoutMs,
  loadWithSelfTest,
  neutralObservation,
  p95,
  probeGpu,
  type GpuLike,
} from './self-test.ts';

const gpuOf = (adapter: unknown): GpuLike => ({ requestAdapter: () => Promise.resolve(adapter) });
/** Adapter thật (GPU tích hợp). */
const HW = gpuOf({
  info: { vendor: 'apple', architecture: 'metal-3', device: '', description: '' },
});
/** Adapter phần mềm đúng như Chromium trên máy ảo không GPU (đo 24/11/2026). */
const SWIFTSHADER = gpuOf({ info: { vendor: 'google', architecture: 'swiftshader' } });

describe('probeGpu (T5.5a)', () => {
  it('không có navigator.gpu, adapter null, requestAdapter ném: none', async () => {
    for (const gpu of [
      undefined,
      gpuOf(null),
      { requestAdapter: () => Promise.reject(new Error('blocked')) },
    ]) {
      expect(await probeGpu(gpu)).toEqual({ kind: 'none' });
    }
  });

  it('adapter phần mềm: SwiftShader, llvmpipe, lavapipe, WARP, isFallbackAdapter', async () => {
    expect(await probeGpu(SWIFTSHADER)).toEqual({ kind: 'software', name: 'google swiftshader' });
    for (const info of [
      { vendor: 'mesa', description: 'llvmpipe (LLVM 17.0.6, 256 bits)' },
      { vendor: 'mesa', device: 'lavapipe' },
      { vendor: 'microsoft', description: 'Microsoft Basic Render Driver' },
      { vendor: 'microsoft', architecture: 'warp' },
      { vendor: 'x', isFallbackAdapter: true },
    ]) {
      expect((await probeGpu(gpuOf({ info }))).kind).toBe('software');
    }
    // `isFallbackAdapter` kiểu cũ nằm trên chính adapter.
    expect((await probeGpu(gpuOf({ isFallbackAdapter: true }))).kind).toBe('software');
  });

  it('adapter thật: hardware, kể cả khi không đọc được tên', async () => {
    expect(await probeGpu(HW)).toEqual({ kind: 'hardware', name: 'apple metal-3' });
    expect(await probeGpu(gpuOf({}))).toEqual({ kind: 'hardware', name: '' });
    const legacy = gpuOf({
      requestAdapterInfo: () => Promise.resolve({ vendor: 'nvidia', architecture: 'ampere' }),
    });
    expect(await probeGpu(legacy)).toEqual({ kind: 'hardware', name: 'nvidia ampere' });
    // Tên có chữ "warp" bên trong từ khác không bị coi là phần mềm.
    expect((await probeGpu(gpuOf({ info: { vendor: 'warpspeed-gpu' } }))).kind).toBe('hardware');
  });
});

/** ORT giả: ghi EP được xin; `create` quyết định kết quả theo EP. */
function fakeOrt(
  create: (ep: string) => Promise<unknown>,
): OrtModule & { seen: unknown[]; env: { wasm: { numThreads?: number; wasmPaths?: unknown } } } {
  const seen: unknown[] = [];
  const mod = {
    env: { wasm: {} as { numThreads?: number; wasmPaths?: unknown } },
    Tensor: ort.Tensor,
    InferenceSession: {
      create: (_m: Uint8Array, opts: { executionProviders: string[] }) => {
        seen.push(opts);
        return create(opts.executionProviders[0] ?? '');
      },
    },
    seen,
  };
  return mod as unknown as ReturnType<typeof fakeOrt>;
}
const okSession = () =>
  Promise.resolve({ inputNames: [], outputNames: [], run: vi.fn(), release: vi.fn() });

describe('createOrtBackend', () => {
  it('một luồng, wasm tự host, xin đúng một EP', async () => {
    for (const ep of ['webgpu', 'wasm'] as const) {
      const mod = fakeOrt(okSession);
      const b = await createOrtBackend(ep, {
        importOrt: () => Promise.resolve(mod),
        wasmPaths: '/ort/',
      });
      await b.createSession(tinyModel);
      expect(mod.env.wasm.numThreads).toBe(1);
      expect(mod.env.wasm.wasmPaths).toBe('/ort/');
      expect(mod.seen).toEqual([{ executionProviders: [ep] }]);
    }
  });

  it('mở phiên lỗi: webgpu_unavailable/session_failed kèm ep', async () => {
    for (const ep of ['webgpu', 'wasm'] as const) {
      const mod = fakeOrt(() => Promise.reject(new Error('no compatible adapter')));
      const b = await createOrtBackend(ep, { importOrt: () => Promise.resolve(mod) });
      const p = new OnnxPolicyRuntime(b, {
        load: () => Promise.resolve({ model: tinyModel, spec: tinySpec }),
      });
      expect(await codeOf(p.load())).toEqual({
        code: 'policy.webgpu_unavailable',
        detail: { reason: 'session_failed', ep },
      });
    }
  });

  it('nạp ORT lỗi: policy.load_failed, thử lại được', async () => {
    const e = await createOrtBackend('wasm', {
      importOrt: () => Promise.reject(new Error('404 ort.mjs')),
    }).catch((x: unknown) => x);
    expect(e).toMatchObject({ code: 'policy.load_failed', retryable: true });
  });
});

describe('p95', () => {
  it('hạng gần nhất', () => {
    expect(p95([5])).toBe(5);
    expect(p95(Array.from({ length: 20 }, (_, i) => i + 1))).toBe(19);
    expect(p95(Array.from({ length: 100 }, (_, i) => 100 - i))).toBe(95);
    expect(() => p95([])).toThrow(RangeError);
  });
});

/** ACT SO-101 như model do job train của Studio tạo: cụm 100 bước ở 30 Hz (3,33 s). */
const ACT_SPEC: PolicySpec = { ...tinySpec, chunkSize: 100, nActionSteps: 100, fps: 30 };

describe('chunkInferTimeoutMs (ADR 0013 sửa 25/11)', () => {
  it('H = clamp(chunkSize / fps × 0,5, 1000, 2000), làm tròn xuống ms', () => {
    // ACT SO-101: 3333 ms × 0,5 = 1666,7 → 1666.
    expect(chunkInferTimeoutMs(ACT_SPEC)).toBe(1666);
    // Cụm ngắn và policy từng bước: giữ đúng 1000 ms như trước.
    expect(chunkInferTimeoutMs({ chunkSize: 30, fps: 30 })).toBe(1000);
    expect(chunkInferTimeoutMs({ chunkSize: 1, fps: 30 })).toBe(1000);
    expect(chunkInferTimeoutMs({ chunkSize: 60, fps: 30 })).toBe(1000);
    // Cụm dài: trần 2000 ms.
    expect(chunkInferTimeoutMs({ chunkSize: 200, fps: 30 })).toBe(2000);
    expect(chunkInferTimeoutMs({ chunkSize: 100, fps: 10 })).toBe(2000);
    expect(() => chunkInferTimeoutMs({ chunkSize: 100, fps: 0 })).toThrow(RangeError);
  });
});

describe('chunkCycleThresholdMs (T5.5c)', () => {
  it('min(chunkSize / fps × 0,5, H − 200 ms), H theo chu kỳ cụm', () => {
    // 3333 ms × 0,5 = 1666,7; H = 1666 → 1466.
    expect(chunkCycleThresholdMs(ACT_SPEC)).toBe(1466);
    // Cụm ngắn: biên theo cụm quyết định. 30 bước ở 30 Hz = 1 s → 500 ms (H giữ 1000).
    expect(chunkCycleThresholdMs({ chunkSize: 30, fps: 30 })).toBe(500);
    // Bên gọi đặt hạn suy luận khác (bridge, H cũ 1000 ms) thì truyền vào.
    expect(chunkCycleThresholdMs(ACT_SPEC, { inferTimeoutMs: 1000 })).toBe(800);
    expect(chunkCycleThresholdMs(ACT_SPEC, { inferTimeoutMs: 5000 })).toBeCloseTo(5000 / 3, 6);
    expect(() => chunkCycleThresholdMs({ chunkSize: 100, fps: 0 })).toThrow(RangeError);
  });
});

/** Policy giả với thời gian suy luận theo danh sách. */
function timedPolicy(
  times: readonly number[],
  spec: PolicySpec = tinySpec,
): PolicyRuntime & { disposed: boolean; calls: number } {
  const self = {
    kind: 'fake' as const,
    disposed: false,
    calls: 0,
    load: () => Promise.resolve(spec),
    spec: () => spec,
    infer(o: Observation): Promise<ActionChunk> {
      const ms = times[self.calls++] ?? 0;
      return Promise.resolve({
        tick: o.tick,
        steps: 1,
        actionDim: 6,
        actions: new Float32Array(6),
        inferenceMs: ms,
      });
    },
    reset: () => Promise.resolve(),
    dispose: () => {
      self.disposed = true;
      return Promise.resolve();
    },
  };
  return self;
}

describe('loadWithSelfTest', () => {
  it('lần khởi động chậm không tính vào p95; đạt thì giữ policy', async () => {
    const p = timedPolicy([972, ...Array<number>(20).fill(40)]);
    const r = await loadWithSelfTest(p);
    expect(r.warmupMs).toEqual([972]);
    expect(r.samplesMs).toHaveLength(20);
    expect(r.p95Ms).toBe(40);
    expect(p.disposed).toBe(false);
  });

  it('T5.5c đạt: ACT 100 bước ở 30 Hz, wasm 0,73 s mỗi lần (số đo thật) dưới ngưỡng chu kỳ cụm 1466 ms', async () => {
    const p = timedPolicy([900, ...Array<number>(18).fill(700), 730, 730], ACT_SPEC);
    const r = await loadWithSelfTest(p, { ep: 'wasm' });
    expect(r.thresholdMs).toBe(1466);
    expect(r.inferTimeoutMs).toBe(1666);
    expect(r.p95Ms).toBe(730);
    expect(p.disposed).toBe(false);
  });

  it('T5.5c ACT 100 bước, H = 1666 ms: p95 1,4 s vẫn đạt, 1,5 s vượt ngưỡng 1466 ms và báo kèm số đo', async () => {
    const ok = await loadWithSelfTest(
      timedPolicy([1500, ...Array<number>(20).fill(1400)], ACT_SPEC),
      { ep: 'wasm' },
    );
    expect(ok.p95Ms).toBe(1400);
    const e = await loadWithSelfTest(
      timedPolicy([1500, ...Array<number>(20).fill(1500)], ACT_SPEC),
      { ep: 'wasm' },
    ).catch((x: unknown) => x);
    expect((e as PolicyError).detail).toMatchObject({ reason: 'too_slow', thresholdMs: 1466 });
  });

  it('T5.5c không đạt: cùng 0,73 s với cụm 30 bước (ngưỡng 500 ms) thì giải phóng, báo rõ số đo, ngưỡng và EP', async () => {
    const p = timedPolicy([900, ...Array<number>(20).fill(730)], {
      ...ACT_SPEC,
      chunkSize: 30,
      nActionSteps: 30,
    });
    const e = await loadWithSelfTest(p, { ep: 'wasm' }).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(PolicyError);
    expect((e as PolicyError).code).toBe('policy.webgpu_unavailable');
    expect((e as PolicyError).detail).toEqual({
      reason: 'too_slow',
      p95Ms: 730,
      thresholdMs: 500,
      runs: 20,
      ep: 'wasm',
    });
    expect((e as PolicyError).message).toBe(
      'suy luận một cụm trên CPU (wasm) p95 730.0 ms vượt ngưỡng 500 ms',
    );
    expect(p.disposed).toBe(true);
  });

  it('ngưỡng truyền tay vẫn được dùng; đúng bằng ngưỡng vẫn đạt', async () => {
    const times = [900, ...Array<number>(18).fill(50), 101, 120];
    const p = timedPolicy(times);
    expect(await codeOf(loadWithSelfTest(p, { runs: 20, thresholdMs: 100 }))).toEqual({
      code: 'policy.webgpu_unavailable',
      detail: { reason: 'too_slow', p95Ms: 101, thresholdMs: 100, runs: 20 },
    });
    expect(p.disposed).toBe(true);
    const r = await loadWithSelfTest(timedPolicy([0, 100]), { runs: 1, thresholdMs: 100 });
    expect(r.p95Ms).toBe(100);
  });

  it('quan sát trung tính đúng chữ ký', () => {
    const o = neutralObservation(tinySpec, 3);
    expect(o.state).toHaveLength(tinySpec.stateNames.length);
    for (const c of tinySpec.cameras)
      expect(o.images[c.name]?.data.length).toBe(c.width * c.height * 3);
  });

  it('chạy thật trên tiny-act.onnx (ORT wasm trong Node)', async () => {
    const p = new OnnxPolicyRuntime(ortWebBackend(ort, { executionProviders: ['wasm'] }), {
      load: () => Promise.resolve({ model: tinyModel, spec: tinySpec }),
    });
    const r = await loadWithSelfTest(p, { runs: 3, thresholdMs: 60_000 });
    expect(r.samplesMs).toHaveLength(3);
    expect(p.spec()).not.toBeNull();
    await p.dispose();
  });
});

async function cachedTiny(): Promise<MemCaches> {
  const caches = new MemCaches();
  await downloadModelToCache({
    repo: REPO,
    revision: SHA_A,
    caches,
    fetch: fakeHub(tinyFiles).fetch,
  });
  return caches;
}

/** ORT thật cho EP wasm; EP webgpu theo `webgpu` (lỗi, hoặc phiên wasm chạy chậm thêm `delayMs`). */
function ortWith(webgpu: { fail: true } | { delayMs: number }): OrtModule & { asked: string[] } {
  const asked: string[] = [];
  const mod = {
    env: { wasm: {} },
    Tensor: ort.Tensor,
    InferenceSession: {
      create: async (m: Uint8Array, o: { executionProviders: string[] }) => {
        const ep = o.executionProviders[0] ?? '';
        asked.push(ep);
        if (ep === 'webgpu' && 'fail' in webgpu) throw new Error('webgpu: no adapter');
        const s = await ort.InferenceSession.create(m, { executionProviders: ['wasm'] });
        if (ep !== 'webgpu' || !('delayMs' in webgpu)) return s;
        const delayMs = webgpu.delayMs;
        return new Proxy(s, {
          get(t, k) {
            if (k === 'run')
              return async (feeds: ort.InferenceSession.FeedsType) => {
                await new Promise((r) => setTimeout(r, delayMs));
                return t.run(feeds);
              };
            const v: unknown = Reflect.get(t, k);
            return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(t) : v;
          },
        });
      },
    },
    asked,
  };
  return mod as unknown as OrtModule & { asked: string[] };
}

describe('openBrowserPolicy: chọn EP (T5.5a, T5.5b)', () => {
  it('máy không có GPU: chọn wasm, không thử WebGPU', async () => {
    const mod = ortOnWasm();
    const r = await openBrowserPolicy({
      repo: REPO,
      revision: SHA_A,
      caches: await cachedTiny(),
      gpu: undefined,
      importOrt: () => Promise.resolve(mod),
      selfTest: { runs: 2, thresholdMs: 60_000 },
    });
    expect(r).toMatchObject({
      executionProvider: 'wasm',
      fallbackReason: 'no_webgpu',
      adapter: '',
    });
    expect(mod.asked).toEqual([['wasm']]);
    await r.policy.dispose();
  });

  it('adapter phần mềm (SwiftShader): chọn wasm, không thử WebGPU', async () => {
    const mod = ortOnWasm();
    const r = await openBrowserPolicy({
      repo: REPO,
      revision: SHA_A,
      caches: await cachedTiny(),
      gpu: SWIFTSHADER,
      importOrt: () => Promise.resolve(mod),
      selfTest: { runs: 2, thresholdMs: 60_000 },
    });
    expect(r).toMatchObject({
      executionProvider: 'wasm',
      fallbackReason: 'software_adapter',
      adapter: 'google swiftshader',
    });
    expect(mod.asked).toEqual([['wasm']]);
    await r.policy.dispose();
  });

  it('có GPU thật: vẫn chọn WebGPU, không mở wasm', async () => {
    const mod = ortOnWasm();
    const r = await openBrowserPolicy({
      repo: REPO,
      revision: SHA_A,
      caches: await cachedTiny(),
      gpu: HW,
      importOrt: () => Promise.resolve(mod),
      selfTest: { runs: 2, thresholdMs: 60_000 },
    });
    expect(r.executionProvider).toBe('webgpu');
    expect(r).not.toHaveProperty('fallbackReason');
    expect(mod.asked).toEqual([['webgpu']]);
    await r.policy.dispose();
  });

  it('ORT thật với EP webgpu trong Node (không có GPU): mở phiên lỗi thì rơi về wasm, lý do session_failed', async () => {
    const r = await openBrowserPolicy({
      repo: REPO,
      revision: SHA_A,
      caches: await cachedTiny(),
      gpu: HW,
      importOrt: () => Promise.resolve(ort),
      selfTest: { runs: 2, thresholdMs: 60_000 },
    });
    expect(r).toMatchObject({ executionProvider: 'wasm', fallbackReason: 'session_failed' });
    await r.policy.dispose();
  });

  it('WebGPU tự đo không đạt: giải phóng phiên WebGPU, rơi về wasm, lý do too_slow', async () => {
    const mod = ortWith({ delayMs: 400 });
    const r = await openBrowserPolicy({
      repo: REPO,
      revision: SHA_A,
      caches: await cachedTiny(),
      gpu: HW,
      importOrt: () => Promise.resolve(mod),
      selfTest: { warmup: 1, runs: 2, thresholdMs: 250 },
    });
    expect(r).toMatchObject({ executionProvider: 'wasm', fallbackReason: 'too_slow' });
    expect(r.selfTest.p95Ms).toBeLessThan(250);
    expect(mod.asked).toEqual(['webgpu', 'wasm']);
    await r.policy.dispose();
  });

  it('wasm cũng không đạt: webgpu_unavailable too_slow, ep wasm, kèm lý do bỏ WebGPU; model vẫn trong cache', async () => {
    const caches = await cachedTiny();
    const r = await codeOf(
      openBrowserPolicy({
        repo: REPO,
        revision: SHA_A,
        caches,
        gpu: undefined,
        importOrt: () => Promise.resolve(ortOnWasm()),
        selfTest: { runs: 2, thresholdMs: -1 },
      }),
    );
    expect(r.code).toBe('policy.webgpu_unavailable');
    expect(r.detail).toMatchObject({
      reason: 'too_slow',
      thresholdMs: -1,
      runs: 2,
      ep: 'wasm',
      webgpuReason: 'no_webgpu',
    });
    expect(await caches.keys()).toHaveLength(1);
  });

  it('commit sai: policy.load_failed trước khi dò GPU và nạp ORT', async () => {
    const importOrt = vi.fn(() => Promise.resolve(ortOnWasm()));
    const requestAdapter = vi.fn(() => Promise.resolve({}));
    const e = await openBrowserPolicy({
      repo: REPO,
      revision: 'main',
      caches: new MemCaches(),
      gpu: { requestAdapter },
      importOrt,
    }).catch((x: unknown) => x);
    expect(e).toMatchObject({ code: 'policy.load_failed' });
    expect(importOrt).not.toHaveBeenCalled();
    expect(requestAdapter).not.toHaveBeenCalled();
  });

  it('model chưa có trong cache trên máy có GPU: load_failed/not_cached, không rơi về wasm', async () => {
    const mod = ortOnWasm();
    const r = await codeOf(
      openBrowserPolicy({
        repo: REPO,
        revision: SHA_A,
        caches: new MemCaches(),
        gpu: HW,
        importOrt: () => Promise.resolve(mod),
      }),
    );
    expect(r).toMatchObject({ code: 'policy.load_failed', detail: { reason: 'not_cached' } });
    expect(mod.asked).toEqual([]);
  });

  it('policyOpener ghi EP và lý do vào selfTest của cổng policy', async () => {
    const open = policyOpener({
      caches: await cachedTiny(),
      gpu: undefined,
      importOrt: () => Promise.resolve(ortOnWasm()),
    });
    const r = await open(
      { repo: REPO, revision: SHA_A, selfTest: { runs: 2, thresholdMs: 60_000 } },
      new AbortController().signal,
      () => undefined,
    );
    expect(r.selfTest).toMatchObject({
      executionProvider: 'wasm',
      fallbackReason: 'no_webgpu',
      runs: 2,
      thresholdMs: 60_000,
      inferTimeoutMs: chunkInferTimeoutMs(tinySpec),
    });
    await r.policy.dispose();
  });
});
