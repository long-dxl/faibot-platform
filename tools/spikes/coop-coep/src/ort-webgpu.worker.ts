// SPDX-License-Identifier: Apache-2.0
// Mục 3: ORT Web, EP WebGPU, trong worker của trang.
import * as ort from 'onnxruntime-web/webgpu';
import { checkOrt } from './ort-check.ts';
import { runInWorker } from './worker-kit.ts';

runInWorker(3, 'ORT WebGPU', async () => {
  const gpu = (navigator as Navigator & { gpu?: { requestAdapter(): Promise<unknown> } }).gpu;
  if (gpu === undefined) return { ok: false, detail: 'navigator.gpu không có trong worker' };
  const adapter = await gpu.requestAdapter();
  if (adapter === null)
    return { ok: false, detail: 'requestAdapter() trả null (máy/trình duyệt không cấp WebGPU)' };
  const r = await checkOrt(ort, 'webgpu');
  const info = (adapter as { info?: { vendor?: string; architecture?: string } }).info;
  return {
    ...r,
    detail: `${r.detail}; adapter ${info?.vendor ?? '?'} ${info?.architecture ?? ''}`.trim(),
  };
});
