// SPDX-License-Identifier: Apache-2.0
// Worker bài thử ghi nguyên tử: mỗi lần ghi thay cả file bằng một phiên bản mới (mọi byte = số phiên bản).
// File bị rách khi đọc lại có hơn một giá trị byte hoặc sai cỡ.
import type { OpfsReply, OpfsRequest, WriteMethod } from './opfs-protocol.ts';

const NAME = 'f.bin';
const TMP = 'f.bin.tmp';

interface SyncHandle {
  truncate(n: number): void;
  write(d: Uint8Array, o?: { at?: number }): number;
  flush(): void;
  close(): void;
}
type FileH = FileSystemFileHandle & {
  createSyncAccessHandle(): Promise<SyncHandle>;
  move(dir: FileSystemDirectoryHandle, name: string): Promise<void>;
};

async function dir(): Promise<FileSystemDirectoryHandle> {
  const root = await navigator.storage.getDirectory();
  return root.getDirectoryHandle('opfs-atomic', { create: true });
}

async function writeOnce(
  d: FileSystemDirectoryHandle,
  m: WriteMethod,
  data: Uint8Array,
): Promise<void> {
  if (m === 'writable') {
    const f = await d.getFileHandle(NAME, { create: true });
    const w = await f.createWritable();
    await w.write(data as Uint8Array<ArrayBuffer>);
    await w.close();
    return;
  }
  const f = (await d.getFileHandle(m === 'swap' ? TMP : NAME, { create: true })) as FileH;
  const h = await f.createSyncAccessHandle();
  try {
    h.truncate(0);
    let at = 0;
    while (at < data.byteLength) at += h.write(data.subarray(at), { at });
    h.flush();
  } finally {
    h.close();
  }
  if (m === 'swap') await f.move(d, NAME);
}

const post = (r: OpfsReply): void => postMessage(r);

async function run(req: OpfsRequest): Promise<void> {
  const d = await dir();
  if (req.phase === 'check') {
    const entries: string[] = [];
    for await (const k of (d as unknown as { keys(): AsyncIterable<string> }).keys())
      entries.push(k);
    let size = -1;
    const values = new Set<number>();
    try {
      const buf = new Uint8Array(
        await (await (await d.getFileHandle(NAME)).getFile()).arrayBuffer(),
      );
      size = buf.byteLength;
      for (let i = 0; i < buf.length; i += 997) values.add(buf[i] ?? -1);
      values.add(buf[buf.length - 1] ?? -1);
    } catch {
      // không có file
    }
    post({
      type: 'check',
      size,
      values: [...values].sort((a, b) => a - b),
      intact: size === req.bytes && values.size === 1,
      entries: entries.sort(),
    });
    return;
  }
  const data = new Uint8Array(req.bytes);
  if (req.phase === 'bench') {
    const ms: number[] = [];
    const n = 20;
    for (let v = 1; v <= n; v++) {
      data.fill(v);
      const t0 = performance.now();
      await writeOnce(d, req.method, data);
      ms.push(performance.now() - t0);
    }
    const sorted = [...ms].sort((a, b) => a - b);
    const total = ms.reduce((s, x) => s + x, 0);
    post({
      type: 'bench',
      writes: n,
      mbPerS: (n * req.bytes) / 1048576 / (total / 1000),
      msP50: sorted[Math.floor(n / 2)] ?? 0,
      msMax: sorted[n - 1] ?? 0,
    });
    return;
  }
  // Bản đầu, rồi ghi đè mãi tới khi tiến trình bị giết.
  for (let writes = 0; ; writes++) {
    const version = (writes % 250) + 1;
    data.fill(version);
    await writeOnce(d, req.method, data);
    if (writes % 4 === 0) post({ type: 'progress', writes: writes + 1, version });
  }
}

self.onmessage = (e: MessageEvent<OpfsRequest>) => {
  run(e.data).catch((err: unknown) =>
    post({
      type: 'error',
      error: err instanceof Error ? `${err.name}: ${err.message}` : String(err),
    }),
  );
};
