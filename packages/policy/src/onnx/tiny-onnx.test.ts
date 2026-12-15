// SPDX-License-Identifier: Apache-2.0
// T5.4: file ONNX tí hon (`tools/export-onnx/tiny`, dưới 1 MB, cùng chữ ký vào/ra với ACT đã xuất) chạy
// qua test hợp đồng PolicyRuntime bằng ONNX Runtime Web (EP wasm, một luồng) trong Node.
import { readFileSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import * as ort from 'onnxruntime-web';
import { describe, expect, it } from 'vitest';
import type { PolicySpec } from '../contracts.ts';
import { parsePolicySpec } from '../spec.ts';
import { describePolicyRuntimeContract, makeObservation } from '../testing/policy-contract.ts';
import { OnnxPolicyRuntime, expectedInputs, imageToChw, type OrtBackend } from './onnx-policy.ts';
import { ortWebBackend } from './ort-web.ts';

ort.env.wasm.numThreads = 1;

const dir = fileURLToPath(new URL('../../../../tools/export-onnx/tiny/', import.meta.url));
const modelPath = `${dir}tiny-act.onnx`;
const model = new Uint8Array(readFileSync(modelPath));
const spec = parsePolicySpec(JSON.parse(readFileSync(`${dir}tiny-act.policy.json`, 'utf8')));
const backend = ortWebBackend(ort, { executionProviders: ['wasm'] });
const source = { load: () => Promise.resolve({ model, spec }) };

describePolicyRuntimeContract(
  'OnnxPolicyRuntime + tiny-act.onnx',
  () => new OnnxPolicyRuntime(backend, source),
);

describe('tiny-act.onnx', () => {
  it('dưới 1 MB, chữ ký ACT: 6 khớp SO-101, 2 camera 640x480, cụm 100', async () => {
    expect(statSync(modelPath).size).toBeLessThan(1024 * 1024);
    expect(spec.stateNames).toHaveLength(6);
    expect(spec.cameras.map((c) => `${c.name}:${c.width}x${c.height}`)).toEqual([
      'front:640x480',
      'wrist:640x480',
    ]);
    expect(spec.chunkSize).toBe(100);
    const s = await backend.createSession(model);
    expect([...s.inputNames].sort()).toEqual(expectedInputs(spec).sort());
    expect(s.outputNames).toEqual(['action']);
    await s.release();
  });

  it('action[0] = state + offset nhỏ (model không học gì, đúng công thức của make_tiny.py)', async () => {
    const p = new OnnxPolicyRuntime(backend, source);
    await p.load();
    const obs = makeObservation(spec, 0, 3);
    const c = await p.infer(obs);
    for (let j = 0; j < 6; j++) {
      const offset = 2 * Math.sin((2 * Math.PI * 1) / 100 + 0.7 * j);
      expect(c.actions[j]).toBeCloseTo((obs.state[j] ?? 0) + offset, 1);
    }
    await p.dispose();
  });

  it('model sai chữ ký bị từ chối: policy.unsupported_model', async () => {
    const other: PolicySpec = { ...spec, cameras: [{ name: 'top', width: 640, height: 480 }] };
    const p = new OnnxPolicyRuntime(backend, {
      load: () => Promise.resolve({ model, spec: other }),
    });
    await expect(p.load()).rejects.toMatchObject({ code: 'policy.unsupported_model' });
  });

  it('phiên lỗi khi chạy: policy.inference_failed', async () => {
    const broken: OrtBackend = {
      createSession: () =>
        Promise.resolve({
          inputNames: expectedInputs(spec),
          outputNames: ['action'],
          run: () => Promise.reject(new Error('gpu lost')),
          release: () => Promise.resolve(),
        }),
    };
    const p = new OnnxPolicyRuntime(broken, source);
    await p.load();
    await expect(p.infer(makeObservation(spec, 0, 1))).rejects.toMatchObject({
      code: 'policy.inference_failed',
    });
  });

  it('imageToChw: HWC RGB8 → CHW [0,1]', () => {
    const chw = imageToChw({
      width: 2,
      height: 1,
      data: new Uint8Array([255, 0, 51, 0, 255, 102]),
    });
    expect(Array.from(chw)).toEqual([1, 0, 0, 1, 0.2, 0.4].map((v) => Math.fround(v)));
  });
});
