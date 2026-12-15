// SPDX-License-Identifier: Apache-2.0
// Chạy model tí hon bằng một bản ORT cho trước và so với kết quả tính tay.
import type { InferenceSession, Tensor } from 'onnxruntime-web';
import { MODEL_INPUT } from './protocol.ts';
import { expected, tinyModel } from './tiny-model.ts';

/** Phần API ORT cần dùng; hai bản `onnxruntime-web/wasm` và `/webgpu` đều có. */
export interface OrtLike {
  readonly env: { wasm: { numThreads?: number; proxy?: boolean } };
  readonly InferenceSession: {
    create(model: Uint8Array, opts: InferenceSession.SessionOptions): Promise<InferenceSession>;
  };
  readonly Tensor: new (type: 'float32', data: Float32Array, dims: readonly number[]) => Tensor;
}

/** Suy luận một lần; đạt khi lệch tuyệt đối mọi phần tử < 1e-5. */
export async function checkOrt(
  ort: OrtLike,
  ep: 'wasm' | 'webgpu',
): Promise<{ ok: boolean; detail: string }> {
  ort.env.wasm.numThreads = 1;
  ort.env.wasm.proxy = false;
  const t0 = performance.now();
  const session = await ort.InferenceSession.create(tinyModel(), { executionProviders: [ep] });
  const tCreate = performance.now() - t0;
  const x = new ort.Tensor('float32', Float32Array.from(MODEL_INPUT), [1, 4]);
  const t1 = performance.now();
  const out = await session.run({ x });
  const tRun = performance.now() - t1;
  const y = out['y'];
  if (y === undefined) return { ok: false, detail: 'không có đầu ra y' };
  const got = Array.from(y.data as Float32Array);
  const want = expected(MODEL_INPUT);
  const maxErr = Math.max(...got.map((v, i) => Math.abs(v - (want[i] ?? Number.NaN))));
  await session.release();
  return {
    ok: maxErr < 1e-5,
    detail: `ep=${ep} y=[${got.join(', ')}] lệch max ${maxErr.toExponential(2)}; tạo phiên ${tCreate.toFixed(0)} ms, chạy ${tRun.toFixed(1)} ms`,
  };
}
