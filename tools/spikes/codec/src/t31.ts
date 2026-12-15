// SPDX-License-Identifier: Apache-2.0
// T3.1 (WP-303a): chạy writer v3 thật trong worker, gửi mọi file của dataset về máy chủ preview
// (/__spike/save?path=…) để tools/compat/tests/test_dataset_v3_video.py kiểm bằng LeRobotDataset 0.6.1.
// Tham số URL: episodes (10), frames (60 khung mỗi episode), codec (h264|av1), mode (quantizer|variable),
// q (QP), save (1|0: 0 thì chỉ đo, không gửi file; dùng cho đo RAM episode dài).
import type { T31Failure, T31Reply, T31Request } from './t31-protocol.ts';

const p = new URLSearchParams(location.search);
const req: T31Request = {
  episodes: Number(p.get('episodes') ?? '10'),
  frames: Number(p.get('frames') ?? '60'),
  codec: p.get('codec') === 'av1' ? 'av1' : 'h264',
  bitrateMode: p.get('mode') === 'quantizer' ? 'quantizer' : 'variable',
  ...(p.get('q') === null ? {} : { quantizer: Number(p.get('q')) }),
  save: p.get('save') !== '0',
};
const tag = p.get('tag') ?? 't31';

const log = (s: string): void => {
  const el = document.getElementById('log');
  if (el !== null) el.textContent += `${s}\n`;
};

async function save(path: string, body: BodyInit | Uint8Array): Promise<void> {
  const r = await fetch(`/__spike/save?path=${encodeURIComponent(path)}`, {
    method: 'POST',
    body: body as BodyInit,
  });
  if (!r.ok) throw new Error(`lưu ${path}: ${r.status}`);
}

const w = new Worker(new URL('./t31.worker.ts', import.meta.url), { type: 'module' });
w.onmessage = (e: MessageEvent<T31Reply | T31Failure>) => {
  void (async () => {
    if ('error' in e.data) {
      await save(`${tag}/result.json`, JSON.stringify(e.data));
      log(e.data.error);
      return;
    }
    const { files, ...result } = e.data;
    for (const [path, data] of files) await save(`${tag}/dataset/${path}`, data);
    await save(`${tag}/result.json`, JSON.stringify(result, null, 2));
    log(JSON.stringify(result.summary));
    const el = document.getElementById('status');
    if (el !== null) el.textContent = 'Xong';
  })();
};
w.onerror = (e) => {
  void save(`${tag}/result.json`, JSON.stringify({ error: `worker lỗi: ${e.message}` }));
};
w.postMessage(req);
