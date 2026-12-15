// SPDX-License-Identifier: Apache-2.0
// Bài thử ghi nguyên tử trên OPFS (WP-305b). Tham số URL: `method` (inplace | writable | swap), `phase`
// (write: ghi đè một file mãi cho tới khi bị giết; check: đọc lại và báo file còn nguyên hay bị rách;
// bench: đo tốc độ ghi), `mb` (cỡ file, mặc định 8), `tag`. Kết quả gửi về /__spike/save.
import type { OpfsReply, OpfsRequest } from './opfs-protocol.ts';

const p = new URLSearchParams(location.search);
const method = p.get('method');
const req: OpfsRequest = {
  method: method === 'writable' || method === 'swap' ? method : 'inplace',
  phase: p.get('phase') === 'check' ? 'check' : p.get('phase') === 'bench' ? 'bench' : 'write',
  bytes: Number(p.get('mb') ?? '8') * 1024 * 1024,
};
const tag = p.get('tag') ?? `opfs-${req.method}`;

async function save(name: string, body: string): Promise<void> {
  await fetch(`/__spike/save?path=${encodeURIComponent(`${tag}/${name}`)}`, {
    method: 'POST',
    body,
  });
}

const w = new Worker(new URL('./opfs.worker.ts', import.meta.url), { type: 'module' });
w.onmessage = (e: MessageEvent<OpfsReply>) => {
  const r = e.data;
  if (r.type === 'progress') {
    void save('progress.json', JSON.stringify(r));
    return;
  }
  void save(
    `${req.phase}.json`,
    JSON.stringify({ request: req, userAgent: navigator.userAgent, ...r }),
  );
};
w.onerror = (e) => void save(`${req.phase}.json`, JSON.stringify({ error: e.message }));
w.postMessage(req);
