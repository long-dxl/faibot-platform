// SPDX-License-Identifier: Apache-2.0
// Trang thử COOP/COEP: chạy lần lượt từng worker, hiện bảng, gửi kết quả về máy chủ preview
// (đường /__spike/*, chỉ có trong bài thử) để ghi ra đĩa.
import type { SpikeResult, WorkerReply } from './protocol.ts';

const violations: string[] = [];
document.addEventListener('securitypolicyviolation', (e) => {
  violations.push(`${e.violatedDirective} ${e.blockedURI}`);
});

function show(r: SpikeResult): void {
  const tr = document.createElement('tr');
  for (const v of [String(r.step), r.name, r.ok ? 'đạt' : 'KHÔNG', String(r.ms), r.detail]) {
    const td = document.createElement('td');
    td.textContent = v;
    tr.append(td);
  }
  document.getElementById('rows')?.append(tr);
}

async function save(name: string, body: BodyInit, type: string): Promise<void> {
  await fetch(`/__spike/save?name=${encodeURIComponent(name)}`, {
    method: 'POST',
    headers: { 'content-type': type },
    body,
  }).catch(() => undefined); // chạy trên host tĩnh thì không có đường này
}

function runWorker(make: () => Worker, step: number, timeoutMs = 60_000): Promise<SpikeResult> {
  return new Promise((resolve) => {
    const w = make();
    const timer = setTimeout(() => {
      w.terminate();
      resolve({
        step,
        name: `worker ${step}`,
        ok: false,
        detail: 'quá giờ',
        ms: timeoutMs,
        cspViolations: [],
      });
    }, timeoutMs);
    w.onerror = (e) => {
      clearTimeout(timer);
      w.terminate();
      resolve({
        step,
        name: `worker ${step}`,
        ok: false,
        detail: `worker lỗi: ${e.message}`,
        ms: 0,
        cspViolations: [],
      });
    };
    w.onmessage = (e: MessageEvent<WorkerReply>) => {
      clearTimeout(timer);
      w.terminate();
      const { result, file } = e.data;
      if (file !== undefined) void save(file.name, file.bytes, 'application/octet-stream');
      resolve(result);
    };
  });
}

async function main(): Promise<void> {
  const t0 = performance.now();
  const results: SpikeResult[] = [];
  const isolated = self.crossOriginIsolated;
  results.push({
    step: 1,
    name: 'self.crossOriginIsolated',
    ok: !isolated,
    detail: `crossOriginIsolated=${String(isolated)}, SharedArrayBuffer ${typeof SharedArrayBuffer === 'undefined' ? 'không có' : 'có'}`,
    ms: 0,
    cspViolations: [],
  });
  show(results[0] as SpikeResult);

  const workers: [number, () => Worker][] = [
    [2, () => new Worker(new URL('./ort-wasm.worker.ts', import.meta.url), { type: 'module' })],
    [3, () => new Worker(new URL('./ort-webgpu.worker.ts', import.meta.url), { type: 'module' })],
    [4, () => new Worker(new URL('./parquet.worker.ts', import.meta.url), { type: 'module' })],
    [5, () => new Worker(new URL('./mp4.worker.ts', import.meta.url), { type: 'module' })],
  ];
  for (const [step, make] of workers) {
    const r = await runWorker(make, step);
    results.push(r);
    show(r);
  }
  const report = {
    userAgent: navigator.userAgent,
    location: location.origin,
    pageCspViolations: violations,
    totalMs: Math.round(performance.now() - t0),
    results,
  };
  await save('result.json', JSON.stringify(report, null, 2), 'application/json');
  const status = document.getElementById('status');
  if (status !== null) {
    status.textContent = `Xong: ${results.filter((r) => r.ok).length}/${results.length} đạt; vi phạm CSP ở trang: ${violations.length}`;
    status.dataset['done'] = '1';
  }
}

void main();
