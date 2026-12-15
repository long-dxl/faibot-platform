// SPDX-License-Identifier: Apache-2.0
// T3.6 / T3.9: trang chạy worker, chuyển tiến độ và kết quả về máy chủ preview (/__spike/save). Tham số URL:
// phase (write | recover | memory), kill (recording | saving), codec, episodes, frames, tag.
import type { T36Reply, T36Request } from './t36-protocol.ts';

const p = new URLSearchParams(location.search);
const phase = p.get('phase');
const req: T36Request = {
  phase: phase === 'recover' || phase === 'memory' ? phase : 'write',
  kill: p.get('kill') === 'saving' ? 'saving' : 'recording',
  codec: p.get('codec') === 'av1' ? 'av1' : 'h264',
  episodes: Number(p.get('episodes') ?? '30'),
  frames: Number(p.get('frames') ?? '1800'),
};
const tag = p.get('tag') ?? 't36';

async function save(path: string, body: BodyInit | Uint8Array): Promise<void> {
  const r = await fetch(`/__spike/save?path=${encodeURIComponent(`${tag}/${path}`)}`, {
    method: 'POST',
    body: body as BodyInit,
  });
  if (!r.ok) throw new Error(`lưu ${path}: ${r.status}`);
}

const samples: unknown[] = [];
const w = new Worker(new URL('./t36.worker.ts', import.meta.url), { type: 'module' });
w.onmessage = (e: MessageEvent<T36Reply>) => {
  const r = e.data;
  void (async () => {
    if (r.type === 'progress') await save(`progress-${req.phase}.json`, JSON.stringify(r));
    else if (r.type === 'sample') {
      samples.push(r);
      await save('samples.json', JSON.stringify(samples));
    } else if (r.type === 'error')
      await save(`${req.phase}.json`, JSON.stringify({ error: r.error }));
    else {
      for (const [path, data] of r.files) await save(`dataset/${path}`, data);
      await save(
        `${req.phase}.json`,
        JSON.stringify({ request: req, userAgent: navigator.userAgent, ...r.result }, null, 2),
      );
    }
  })();
};
w.onerror = (e) =>
  void save(`${req.phase}.json`, JSON.stringify({ error: `worker lỗi: ${e.message}` }));
w.postMessage(req);
