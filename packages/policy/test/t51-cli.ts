// SPDX-License-Identifier: Apache-2.0
// Cầu cho T5.1 (tools/export-onnx/tests/test_export_act.py): chạy `OnnxPolicyRuntime` (đường của Studio:
// ảnh RGB8 HWC → tensor, ORT Web) trên chuỗi quan sát do Python ghi, ghi cụm action ra file.
// EP wasm vì máy ảo không có GPU; phần WebGPU đo trên Mac. Chạy:
//   node packages/policy/test/t51-cli.ts <thư mục model> <thư mục ca>
// Ca: `case.json` { n, stateFile, cameras: [{ name, file }] }; `stateFile` float32 n×S; mỗi ảnh uint8
// n×H×W×3. Ghi `web-actions.f32` (n×chunk×A, float32 little-endian) và `web-result.json`.
/// <reference types="node" />
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import * as ort from 'onnxruntime-web';
import { OnnxPolicyRuntime } from '../src/onnx/onnx-policy.ts';
import { ortWebBackend } from '../src/onnx/ort-web.ts';
import { p95 } from '../src/onnx/self-test.ts';
import { parsePolicySpec } from '../src/spec.ts';

interface CaseIn {
  n: number;
  stateFile: string;
  cameras: { name: string; file: string }[];
}

function f32(path: string): Float32Array {
  const b = readFileSync(path);
  return new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength));
}

async function main(modelDir: string, caseDir: string): Promise<void> {
  ort.env.wasm.numThreads = 1;
  const spec = parsePolicySpec(
    JSON.parse(readFileSync(join(modelDir, 'model.policy.json'), 'utf8')),
  );
  const model = new Uint8Array(readFileSync(join(modelDir, 'model.onnx')));
  const c = JSON.parse(readFileSync(join(caseDir, 'case.json'), 'utf8')) as CaseIn;
  const S = spec.stateNames.length;
  const state = f32(join(caseDir, c.stateFile));
  if (state.length !== c.n * S) throw new Error(`state ${state.length} ≠ ${c.n}×${S}`);
  const imgs = new Map(c.cameras.map((k) => [k.name, readFileSync(join(caseDir, k.file))]));
  const p = new OnnxPolicyRuntime(ortWebBackend(ort, { executionProviders: ['wasm'] }), {
    load: () => Promise.resolve({ model, spec }),
  });
  await p.load();
  const chunks: Float32Array[] = [];
  const times: number[] = [];
  let steps = 0;
  let dim = 0;
  for (let i = 0; i < c.n; i++) {
    const images: Record<string, { width: number; height: number; data: Uint8Array }> = {};
    for (const cam of spec.cameras) {
      const buf = imgs.get(cam.name);
      if (buf === undefined) throw new Error(`ca thiếu ảnh ${cam.name}`);
      const sz = cam.width * cam.height * 3;
      images[cam.name] = {
        width: cam.width,
        height: cam.height,
        data: new Uint8Array(buf.buffer, buf.byteOffset + i * sz, sz),
      };
    }
    const out = await p.infer({
      tick: i,
      tMs: 0,
      state: state.slice(i * S, (i + 1) * S),
      images,
    });
    chunks.push(out.actions);
    times.push(out.inferenceMs);
    steps = out.steps;
    dim = out.actionDim;
  }
  await p.dispose();
  const all = new Float32Array(chunks.reduce((s, a) => s + a.length, 0));
  let off = 0;
  for (const a of chunks) {
    all.set(a, off);
    off += a.length;
  }
  writeFileSync(join(caseDir, 'web-actions.f32'), new Uint8Array(all.buffer));
  writeFileSync(
    join(caseDir, 'web-result.json'),
    JSON.stringify({ n: c.n, steps, actionDim: dim, ep: 'wasm', p95Ms: p95(times) }),
  );
}

const [modelDir, caseDir] = process.argv.slice(2);
if (modelDir === undefined || caseDir === undefined) {
  process.stderr.write('dùng: t51-cli.ts <thư mục model> <thư mục ca>\n');
  process.exit(2);
}
await main(modelDir, caseDir);
