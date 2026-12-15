// SPDX-License-Identifier: Apache-2.0
// Model tí hon hợp lệ: ORT Web (bản cho Node, wasm một luồng) nạp và chạy đúng.
import * as ort from 'onnxruntime-web';
import { describe, expect, it } from 'vitest';
import { MODEL_INPUT } from '../src/protocol.ts';
import { expected, tinyModel } from '../src/tiny-model.ts';

describe('tiny ONNX model', () => {
  it('dưới 1 KB và ORT chạy ra đúng relu(xW + b)', async () => {
    const bytes = tinyModel();
    expect(bytes.byteLength).toBeLessThan(1024);
    ort.env.wasm.numThreads = 1;
    const session = await ort.InferenceSession.create(bytes, { executionProviders: ['wasm'] });
    const out = await session.run({
      x: new ort.Tensor('float32', Float32Array.from(MODEL_INPUT), [1, 4]),
    });
    const y = Array.from(out['y']?.data as Float32Array);
    const want = expected(MODEL_INPUT);
    y.forEach((v, i) => expect(v).toBeCloseTo(want[i] ?? Number.NaN, 5));
    await session.release();
  });
});
