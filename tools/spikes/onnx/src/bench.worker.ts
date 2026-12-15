// SPDX-License-Identifier: Apache-2.0
// Đo ACT ONNX trong worker: thời gian tạo phiên, p50/p95 mỗi lần suy luận, sai lệch so với PyTorch
// (LeRobot 0.6.1) trên các quan sát mẫu do `export_act.py` ghi.
import * as ort from 'onnxruntime-web/webgpu';

interface Meta {
  count: number;
  state_dim: number;
  image_keys: string[];
  image_shape: [number, number, number];
  chunk_size: number;
  action_dim: number;
}

async function f32(url: string): Promise<Float32Array> {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
  return new Float32Array(await r.arrayBuffer());
}

function pct(xs: number[], q: number): number {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.round(q * (s.length - 1)))] ?? NaN;
}

self.onmessage = async (ev: MessageEvent<{ ep: 'webgpu' | 'wasm'; model: string; n: number }>) => {
  const { ep, model, n } = ev.data;
  try {
    ort.env.wasm.numThreads = 1;
    ort.env.wasm.proxy = false;
    if (ep === 'webgpu') {
      const gpu = (navigator as Navigator & { gpu?: { requestAdapter(): Promise<unknown> } }).gpu;
      if (gpu === undefined || (await gpu.requestAdapter()) === null)
        throw new Error('không có WebGPU');
    }
    const meta = (await (await fetch('/samples/meta.json')).json()) as Meta;
    const state = await f32('/samples/state.bin');
    const images = await Promise.all(meta.image_keys.map((k) => f32(`/samples/${k}.bin`)));
    const ref = await f32('/samples/action.bin');
    const t0 = performance.now();
    const bytes = new Uint8Array(await (await fetch(`/models/act_${model}.onnx`)).arrayBuffer());
    const tFetch = performance.now() - t0;
    const session = await ort.InferenceSession.create(bytes, { executionProviders: [ep] });
    const tCreate = performance.now() - t0 - tFetch;
    const [c, h, w] = meta.image_shape;
    const img = c * h * w;
    const chunk = meta.chunk_size * meta.action_dim;
    const feeds = (i: number): Record<string, ort.Tensor> => {
      const f: Record<string, ort.Tensor> = {
        'observation.state': new ort.Tensor(
          'float32',
          state.slice(i * meta.state_dim, (i + 1) * meta.state_dim),
          [1, meta.state_dim],
        ),
      };
      meta.image_keys.forEach((k, j) => {
        f[k] = new ort.Tensor(
          'float32',
          (images[j] as Float32Array).slice(i * img, (i + 1) * img),
          [1, c, h, w],
        );
      });
      return f;
    };
    const diffs: number[] = [];
    const times: number[] = [];
    let first = NaN;
    for (let it = 0; it < n + 3; it++) {
      const i = it % meta.count;
      const fd = feeds(i);
      const s0 = performance.now();
      const out = await session.run(fd);
      const ms = performance.now() - s0;
      const a = out['action']?.data as Float32Array;
      if (it === 0) first = ms;
      if (it >= 3) times.push(ms); // bỏ 3 lần khởi động
      let d = 0;
      for (let k = 0; k < chunk; k++)
        d = Math.max(d, Math.abs((a[k] ?? NaN) - (ref[i * chunk + k] ?? NaN)));
      diffs.push(d);
    }
    await session.release();
    postMessage({
      ok: true,
      ep,
      model,
      runs: times.length,
      fetchMs: tFetch,
      createSessionMs: tCreate,
      firstRunMs: first,
      p50Ms: pct(times, 0.5),
      p95Ms: pct(times, 0.95),
      maxMs: Math.max(...times),
      maxAbsDiff: Math.max(...diffs),
      p95AbsDiff: pct(diffs, 0.95),
      userAgent: navigator.userAgent,
    });
  } catch (e) {
    postMessage({
      ok: false,
      ep,
      model,
      error: e instanceof Error ? `${e.name}: ${e.message}` : String(e),
    });
  }
};
