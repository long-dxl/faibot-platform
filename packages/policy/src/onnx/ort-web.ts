// SPDX-License-Identifier: Apache-2.0
// `OrtBackend` trên ONNX Runtime Web (MIT). Nhận module `onnxruntime-web` qua tham số để bên gọi tự
// `import()` lười trong worker (ADR 0008 mục 9: ORT trong worker riêng, `numThreads = 1`, wasm tự host).
import type * as Ort from 'onnxruntime-web';
import type { FeedTensor, OrtBackend, OrtSession, OutTensor } from './onnx-policy.ts';

/** Tuỳ chọn phiên: thứ tự execution provider, ví dụ `['webgpu', 'wasm']`. */
export interface OrtWebOptions {
  readonly executionProviders: readonly ('webgpu' | 'wasm')[];
}

/** Dựng `OrtBackend` từ module `onnxruntime-web` đã nạp. */
export function ortWebBackend(ort: typeof Ort, options: OrtWebOptions): OrtBackend {
  return {
    async createSession(model: Uint8Array): Promise<OrtSession> {
      const session = await ort.InferenceSession.create(model, {
        executionProviders: [...options.executionProviders],
      });
      return {
        inputNames: session.inputNames,
        outputNames: session.outputNames,
        async run(
          feeds: Readonly<Record<string, FeedTensor>>,
        ): Promise<Readonly<Record<string, OutTensor>>> {
          const input: Record<string, Ort.Tensor> = {};
          for (const [name, t] of Object.entries(feeds))
            input[name] = new ort.Tensor('float32', t.data, [...t.dims]);
          const out = await session.run(input);
          const res: Record<string, OutTensor> = {};
          for (const [name, t] of Object.entries(out)) res[name] = { data: t.data, dims: t.dims };
          return res;
        },
        release: () => session.release(),
      };
    },
  };
}
