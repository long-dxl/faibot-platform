// SPDX-License-Identifier: Apache-2.0
// Trang bài thử: chạy worker đo, hiện và lưu kết quả. Tham số URL: `?ep=webgpu|wasm&model=fp32|fp16&n=100`.
const q = new URLSearchParams(location.search);
const ep = q.get('ep') ?? 'webgpu';
const model = q.get('model') ?? 'fp32';
const n = Number(q.get('n') ?? '100');
const log = document.getElementById('log') as HTMLElement;

const worker = new Worker(new URL('./bench.worker.ts', import.meta.url), { type: 'module' });
worker.onmessage = (ev: MessageEvent<unknown>) => {
  const text = JSON.stringify(ev.data, null, 2);
  log.textContent = `${text}\nXong`;
  void fetch(`/__spike/save?name=bench-${model}-${ep}.json`, { method: 'POST', body: text });
};
worker.postMessage({ ep, model, n });
