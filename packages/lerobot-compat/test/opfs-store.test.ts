// SPDX-License-Identifier: Apache-2.0
// WP-305a: test hợp đồng `DatasetStore` chung cho MemoryStore và OpfsDatasetStore (OPFS giả trong Node),
// và T3.7 (quota thấp giả lập: từ chối ghi, báo rõ).
import { describe, expect, it } from 'vitest';
import type { DatasetStore } from '@faibotic/contracts';
import { DatasetError } from '../src/dataset-v3/errors.ts';
import { MemoryStore } from '../src/dataset-v3/memory-store.ts';
import {
  OpfsDatasetStore,
  exportDatasetFiles,
  type LockManagerLike,
  type OpfsDirectory,
  type OpfsFile,
  type OpfsSyncHandle,
  type OpfsWritable,
  type StorageLike,
} from '../src/dataset-v3/opfs-store.ts';
import { OpfsDatasetStorage } from '../src/dataset-v3/storage.ts';
import { createV3Writer } from '../src/dataset-v3/writer.ts';
import { parquetDecoder, parquetEncoder } from '../src/dataset-v3/parquet.ts';
import * as parquetWasm from 'parquet-wasm';

function notFound(): Error {
  const e = new Error('not found');
  e.name = 'NotFoundError';
  return e;
}

/** OPFS giả: cây thư mục trong bộ nhớ, đếm dung lượng đã dùng. */
class FakeOpfs implements StorageLike {
  usage = 0;
  quota = 10 * 1024 ** 3;
  persistedFlag = false;
  grantPersist = true;
  syncWrites = 0;
  moves = 0;
  /** Có `createWritable` (Chrome, Firefox); tắt để thử đường `swap`. */
  writable = false;
  /** Có `move`; tắt (cùng `writable = false`) để thử đường `inplace`. */
  movable = true;
  readonly root: FakeDir = new FakeDir('', this);
  estimate(): Promise<{ usage: number; quota: number }> {
    return Promise.resolve({ usage: this.usage, quota: this.quota });
  }
  persisted(): Promise<boolean> {
    return Promise.resolve(this.persistedFlag);
  }
  persist(): Promise<boolean> {
    this.persistedFlag = this.grantPersist;
    return Promise.resolve(this.persistedFlag);
  }
  getDirectory(): Promise<OpfsDirectory> {
    return Promise.resolve(this.root);
  }
}

class FakeFile implements OpfsFile {
  readonly kind = 'file' as const;
  data = new Uint8Array(0);
  constructor(
    public name: string,
    private readonly fs: FakeOpfs,
    public parent: FakeDir | null = null,
  ) {
    if (fs.writable) this.createWritable = this.makeWritable;
    if (fs.movable) this.move = this.doMove;
  }
  createWritable?: () => Promise<OpfsWritable>;
  move?: (dir: OpfsDirectory, name: string) => Promise<void>;
  /** Như chuẩn: ghi vào bản hoán đổi, chỉ thay file khi `close`; `abort` bỏ bản hoán đổi. */
  private readonly makeWritable = (): Promise<OpfsWritable> => {
    let swap = new Uint8Array(0);
    return Promise.resolve({
      write: (d: Uint8Array): Promise<void> => {
        if (this.failWrite) return Promise.reject(new Error('tab bị đóng'));
        const next = new Uint8Array(swap.byteLength + d.byteLength);
        next.set(swap);
        next.set(d, swap.byteLength);
        swap = next;
        return Promise.resolve();
      },
      close: (): Promise<void> => {
        this.fs.usage += swap.byteLength - this.data.byteLength;
        this.data = swap;
        return Promise.resolve();
      },
      abort: (): Promise<void> => Promise.resolve(),
    });
  };
  failWrite = false;
  private readonly doMove = (dir: OpfsDirectory, name: string): Promise<void> => {
    const d = dir as FakeDir;
    const old = d.entries.get(name);
    if (old instanceof FakeFile) this.fs.usage -= old.data.byteLength;
    this.parent?.entries.delete(this.name);
    this.name = name;
    this.parent = d;
    d.entries.set(name, this);
    this.fs.moves++;
    return Promise.resolve();
  };
  getFile(): Promise<{ size: number; arrayBuffer(): Promise<ArrayBuffer> }> {
    const copy = this.data.slice();
    return Promise.resolve({
      size: copy.byteLength,
      arrayBuffer: () => Promise.resolve(copy.buffer),
    });
  }
  createSyncAccessHandle = (): Promise<OpfsSyncHandle> => {
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const file = this;
    let buf = file.data.slice();
    return Promise.resolve({
      truncate(size: number): void {
        buf = buf.slice(0, size);
      },
      write(d: Uint8Array, o?: { at?: number }): number {
        const at = o?.at ?? 0;
        const next = new Uint8Array(Math.max(buf.byteLength, at + d.byteLength));
        next.set(buf);
        next.set(d, at);
        buf = next;
        return d.byteLength;
      },
      flush(): void {
        file.fs.usage += buf.byteLength - file.data.byteLength;
        file.data = buf.slice();
        file.fs.syncWrites++;
      },
      close(): void {},
    });
  };
}

class FakeDir implements OpfsDirectory {
  readonly kind = 'directory' as const;
  readonly entries = new Map<string, FakeDir | FakeFile>();
  constructor(
    readonly name: string,
    private readonly fs: FakeOpfs,
  ) {}
  getDirectoryHandle(name: string, o?: { create?: boolean }): Promise<OpfsDirectory> {
    const e = this.entries.get(name);
    if (e instanceof FakeDir) return Promise.resolve(e);
    if (e !== undefined) return Promise.reject(notFound());
    if (o?.create !== true) return Promise.reject(notFound());
    const d = new FakeDir(name, this.fs);
    this.entries.set(name, d);
    return Promise.resolve(d);
  }
  getFileHandle(name: string, o?: { create?: boolean }): Promise<OpfsFile> {
    const e = this.entries.get(name);
    if (e instanceof FakeFile) return Promise.resolve(e);
    if (e !== undefined || o?.create !== true) return Promise.reject(notFound());
    const f = new FakeFile(name, this.fs, this);
    this.entries.set(name, f);
    return Promise.resolve(f);
  }
  removeEntry(name: string, o?: { recursive?: boolean }): Promise<void> {
    const e = this.entries.get(name);
    if (e === undefined) return Promise.reject(notFound());
    if (e instanceof FakeDir && e.entries.size > 0 && o?.recursive !== true) {
      const err = new Error('không rỗng');
      err.name = 'InvalidModificationError';
      return Promise.reject(err);
    }
    const drop = (x: FakeDir | FakeFile): void => {
      if (x instanceof FakeFile) this.fs.usage -= x.data.byteLength;
      else for (const c of x.entries.values()) drop(c);
    };
    drop(e);
    this.entries.delete(name);
    return Promise.resolve();
  }
  async *values(): AsyncIterable<OpfsDirectory | OpfsFile> {
    for (const e of [...this.entries.values()]) {
      await Promise.resolve();
      yield e;
    }
  }
}

const bytes = (...xs: number[]): Uint8Array => Uint8Array.from(xs);

async function rootOf(fs: FakeOpfs, ns: string, name: string): Promise<FakeDir> {
  return (await (
    await (await fs.root.getDirectoryHandle('datasets')).getDirectoryHandle(ns)
  ).getDirectoryHandle(name)) as FakeDir;
}

/** `navigator.locks` giả, `ifAvailable` như chuẩn: bận thì gọi callback với `null`. */
class FakeLocks implements LockManagerLike {
  readonly held = new Set<string>();
  async request(
    name: string,
    _o: { ifAvailable: true },
    cb: (lock: unknown) => Promise<void>,
  ): Promise<void> {
    if (this.held.has(name)) return cb(null);
    this.held.add(name);
    try {
      await cb({ name });
    } finally {
      this.held.delete(name);
    }
  }
}

function describeDatasetStoreContract(name: string, make: () => Promise<DatasetStore>): void {
  describe(`DatasetStore hợp đồng: ${name}`, () => {
    it('ghi, đọc, ghi đè', async () => {
      const s = await make();
      await s.write('meta/info.json', bytes(1, 2, 3, 4));
      expect(await s.read('meta/info.json')).toEqual(bytes(1, 2, 3, 4));
      await s.write('meta/info.json', bytes(9));
      expect(await s.read('meta/info.json')).toEqual(bytes(9));
    });
    it('đọc file không có trả null', async () => {
      const s = await make();
      expect(await s.read('meta/none.json')).toBeNull();
      expect(await s.read('khong/co/thu-muc.bin')).toBeNull();
    });
    it('bản đọc là bản sao, sửa không ảnh hưởng kho', async () => {
      const s = await make();
      const src = bytes(5, 6);
      await s.write('a.bin', src);
      src[0] = 0;
      const r = (await s.read('a.bin')) as Uint8Array;
      r[1] = 0;
      expect(await s.read('a.bin')).toEqual(bytes(5, 6));
    });
    it('xoá; xoá file không có không lỗi', async () => {
      const s = await make();
      await s.write('data/chunk-000/file-000.parquet', bytes(1));
      await s.remove('data/chunk-000/file-000.parquet');
      expect(await s.read('data/chunk-000/file-000.parquet')).toBeNull();
      await s.remove('data/chunk-000/file-000.parquet');
      await s.remove('khong/co.bin');
    });
    it('list đệ quy theo tiền tố, sắp xếp', async () => {
      const s = await make();
      for (const p of [
        'videos/observation.images.top/chunk-000/file-000.mp4',
        'data/chunk-000/file-000.parquet',
        'meta/info.json',
        'meta/episodes/chunk-000/file-000.parquet',
      ])
        await s.write(p, bytes(1));
      expect(await s.list('meta/')).toEqual([
        'meta/episodes/chunk-000/file-000.parquet',
        'meta/info.json',
      ]);
      expect(await s.list('')).toHaveLength(4);
      expect(await s.list('none/')).toEqual([]);
    });
    it('exportDatasetFiles lấy đủ mọi file', async () => {
      const s = await make();
      await s.write('meta/info.json', bytes(1));
      await s.write('data/x.parquet', bytes(2, 3));
      expect(await exportDatasetFiles(s)).toEqual({
        'data/x.parquet': bytes(2, 3),
        'meta/info.json': bytes(1),
      });
    });
  });
}

describeDatasetStoreContract('MemoryStore', () => Promise.resolve(new MemoryStore()));
describeDatasetStoreContract('OpfsDatasetStore (OPFS giả)', () =>
  OpfsDatasetStore.open('faibotic/test', { storage: new FakeOpfs() }),
);

describe('OpfsDatasetStore', () => {
  it('đặt dataset dưới datasets/<namespace>/<tên>, ghi bằng sync access handle', async () => {
    const fs = new FakeOpfs();
    const s = await OpfsDatasetStore.open('lab-a/pick-cube', { storage: fs });
    await s.write('meta/info.json', bytes(1, 2));
    expect(fs.syncWrites).toBe(1);
    const ds = (await (
      await fs.root.getDirectoryHandle('datasets')
    ).getDirectoryHandle('lab-a')) as FakeDir;
    expect([...ds.entries.keys()]).toEqual(['pick-cube']);
    const other = await OpfsDatasetStore.open('lab-a/other', { storage: fs });
    expect(await other.list('')).toEqual([]);
  });

  it('xoá file cuối của thư mục thì xoá luôn thư mục cha rỗng (không còn .faibotic/ rỗng), không tới gốc dataset', async () => {
    const fs = new FakeOpfs();
    const s = await OpfsDatasetStore.open('lab-a/pick-cube', { storage: fs });
    await s.write('.faibotic/open.json', bytes(1));
    await s.write('videos/observation.images.up/chunk-000/file-000.mp4', bytes(1));
    await s.write('videos/observation.images.up/chunk-000/file-001.mp4', bytes(1));
    await s.write('videos/observation.images.side/chunk-000/file-000.mp4', bytes(1));
    await s.write('README.md', bytes(1));
    const root = await rootOf(fs, 'lab-a', 'pick-cube');
    await s.remove('.faibotic/open.json');
    expect([...root.entries.keys()].sort()).toEqual(['README.md', 'videos']);
    await s.remove('videos/observation.images.up/chunk-000/file-001.mp4');
    await s.remove('videos/observation.images.up/chunk-000/file-000.mp4');
    const videos = root.entries.get('videos') as FakeDir;
    expect([...videos.entries.keys()]).toEqual(['observation.images.side']);
    await s.remove('videos/observation.images.side/chunk-000/file-000.mp4');
    await s.remove('README.md');
    // Gốc dataset còn (rỗng), thư mục không có gì bên trong.
    expect(await rootOf(fs, 'lab-a', 'pick-cube')).toBe(root);
    expect(root.entries.size).toBe(0);
    // Xoá file không có không lỗi, không đụng thư mục khác.
    await s.write('meta/info.json', bytes(1));
    await s.remove('meta/khong-co.json');
    expect(await s.list('')).toEqual(['meta/info.json']);
  });

  it('từ chối repoId và đường dẫn lạ', async () => {
    await expect(OpfsDatasetStore.open('../x', { storage: new FakeOpfs() })).rejects.toMatchObject({
      code: 'dataset.meta_invalid',
    });
    const s = await OpfsDatasetStore.open('a/b', { storage: new FakeOpfs() });
    await expect(s.write('../ngoai.bin', bytes(1))).rejects.toMatchObject({ code: 'dataset.io' });
  });

  it('status và persist', async () => {
    const fs = new FakeOpfs();
    const s = await OpfsDatasetStore.open('a/b', { storage: fs });
    await s.write('x.bin', new Uint8Array(1000));
    expect(await s.status()).toEqual({ usageBytes: 1000, quotaBytes: fs.quota, persisted: false });
    expect(await s.persist()).toBe(true);
    expect((await s.status()).persisted).toBe(true);
    const fs2 = new FakeOpfs();
    fs2.grantPersist = false;
    const s2 = await OpfsDatasetStore.open('a/b', { storage: fs2 });
    expect(await s2.persist()).toBe(false);
  });

  it('T3.7: quota thấp giả lập thì từ chối ghi, báo rõ, không ghi gì', async () => {
    const fs = new FakeOpfs();
    fs.quota = 600 * 1024 * 1024;
    fs.usage = 99 * 1024 * 1024;
    const s = await OpfsDatasetStore.open('a/b', { storage: fs });
    await s.write('nho.bin', new Uint8Array(1024)); // còn > 500 MB sau khi ghi
    const err = await s.write('lon.mp4', new Uint8Array(2 * 1024 * 1024)).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DatasetError);
    expect((err as DatasetError).code).toBe('dataset.quota');
    expect((err as DatasetError).message).toMatch(/MB trống.*500 MB/);
    expect(await s.read('lon.mp4')).toBeNull();
    expect(await s.list('')).toEqual(['nho.bin']);
  });

  it('QuotaExceededError của trình duyệt thành dataset.quota', async () => {
    const fs = new FakeOpfs();
    const s = await OpfsDatasetStore.open('a/b', { storage: fs });
    const dir = (await fs.root.getDirectoryHandle('datasets')) as FakeDir;
    const file = new FakeFile('x.bin', fs);
    delete file.move;
    file.createSyncAccessHandle = (): Promise<OpfsSyncHandle> => {
      const e = new Error('full');
      e.name = 'QuotaExceededError';
      return Promise.reject(e);
    };
    const root = (await (await dir.getDirectoryHandle('a')).getDirectoryHandle('b')) as FakeDir;
    root.entries.set('x.bin', file);
    await expect(s.write('x.bin', bytes(1))).rejects.toMatchObject({ code: 'dataset.quota' });
  });

  it('ghi nguyên tử (swap): lỗi giữa chừng thì file giữ bản cũ, không sót file tạm', async () => {
    const fs = new FakeOpfs();
    const s = await OpfsDatasetStore.open('a/b', { storage: fs });
    await s.write('meta/info.json', bytes(1, 2, 3, 4));
    expect(s.lastWriteMethod).toBe('swap');
    expect(s.atomic).toBe(true);
    const meta = (await (await rootOf(fs, 'a', 'b')).getDirectoryHandle('meta')) as FakeDir;
    // Lần ghi sau: file tạm hỏng giữa chừng (tab bị đóng).
    const realGet = meta.getFileHandle.bind(meta);
    meta.getFileHandle = async (name, o) => {
      const f = (await realGet(name, o)) as FakeFile;
      if (name.endsWith('.faibotic-tmp'))
        f.createSyncAccessHandle = (): Promise<OpfsSyncHandle> =>
          Promise.resolve({
            truncate(): void {},
            write(): number {
              throw new Error('tab bị đóng');
            },
            flush(): void {},
            close(): void {},
          });
      return f;
    };
    await expect(s.write('meta/info.json', bytes(9, 9, 9, 9))).rejects.toMatchObject({
      code: 'dataset.io',
    });
    expect(await s.read('meta/info.json')).toEqual(bytes(1, 2, 3, 4));
    expect(await s.list('meta/')).toEqual(['meta/info.json']);
  });

  it('ghi nguyên tử (writable): lỗi giữa chừng thì file giữ bản cũ; mặc định chọn writable khi có', async () => {
    const fs = new FakeOpfs();
    fs.writable = true;
    const s = await OpfsDatasetStore.open('a/b', { storage: fs });
    await s.write('x.bin', bytes(1, 2));
    expect(s.lastWriteMethod).toBe('writable');
    expect(fs.syncWrites).toBe(0);
    const f = (await rootOf(fs, 'a', 'b')).entries.get('x.bin') as FakeFile;
    f.failWrite = true;
    await expect(s.write('x.bin', bytes(3, 4))).rejects.toMatchObject({ code: 'dataset.io' });
    expect(await s.read('x.bin')).toEqual(bytes(1, 2));
  });

  it('trình duyệt không có createWritable lẫn move: ghi tại chỗ, atomic = false', async () => {
    const fs = new FakeOpfs();
    fs.movable = false;
    const s = await OpfsDatasetStore.open('a/b', { storage: fs });
    expect(s.atomic).toBeNull();
    await s.write('x.bin', bytes(5));
    expect(s.lastWriteMethod).toBe('inplace');
    expect(s.atomic).toBe(false);
    expect(await s.read('x.bin')).toEqual(bytes(5));
  });

  it('khoá Web Locks: lần hai bị từ chối (locked), nhả thì lấy lại được', async () => {
    const locks = new FakeLocks();
    const fs = new FakeOpfs();
    const s = await OpfsDatasetStore.open('a/b', { storage: fs, locks });
    const l1 = await s.lock();
    await expect(s.lock()).rejects.toMatchObject({
      code: 'dataset.state',
      detail: { reason: 'locked' },
    });
    const other = await OpfsDatasetStore.open('a/c', { storage: fs, locks });
    (await other.lock()).release();
    l1.release();
    l1.release();
    (await s.lock()).release();
  });

  it('không có sync access handle (luồng chính) thì dùng createWritable', async () => {
    const fs = new FakeOpfs();
    const s = await OpfsDatasetStore.open('a/b', { storage: fs });
    const root = (await (
      await (await fs.root.getDirectoryHandle('datasets')).getDirectoryHandle('a')
    ).getDirectoryHandle('b')) as FakeDir;
    const file = new FakeFile('w.bin', fs);
    const written: Uint8Array[] = [];
    Object.assign(file, {
      createSyncAccessHandle: undefined,
      createWritable: () =>
        Promise.resolve({
          write: (d: Uint8Array) => {
            written.push(d.slice());
            file.data = d.slice();
            return Promise.resolve();
          },
          close: () => Promise.resolve(),
        }),
    });
    root.entries.set('w.bin', file);
    await s.write('w.bin', bytes(7, 8));
    expect(written).toEqual([bytes(7, 8)]);
    expect(await s.read('w.bin')).toEqual(bytes(7, 8));
  });
});

describe('OpfsDatasetStorage (C9 v0.2)', () => {
  const encodeParquet = parquetEncoder(parquetWasm);
  const decodeParquet = parquetDecoder(parquetWasm);
  const meta = {
    robotType: 'so_follower',
    fps: 30,
    features: { action: { dtype: 'float32', shape: [1], names: ['a.pos'] } },
  } as const;

  async function seed(fs: FakeOpfs, locks: FakeLocks, repoId: string, eps: number, crash = false) {
    const store = await OpfsDatasetStore.open(repoId, { storage: fs, locks });
    const w = createV3Writer({ store, encodeParquet, decodeParquet });
    await w.begin({ ...meta, repoId });
    for (let i = 0; i < eps; i++) {
      w.addFrame({ values: { action: Float32Array.of(i) }, t: i });
      await w.endEpisode(`task ${i % 2}`);
    }
    if (!crash) {
      await w.finalize();
      return;
    }
    w.addFrame({ values: { action: Float32Array.of(9) }, t: 9 });
    await new Promise((r) => setTimeout(r, 0));
    // Tab chết: trình duyệt nhả khoá, file đánh dấu còn lại.
    locks.held.clear();
  }

  it('liệt kê, tóm tắt kèm episode, khôi phục, dọn', async () => {
    const fs = new FakeOpfs();
    const locks = new FakeLocks();
    await seed(fs, locks, 'lab/a', 2);
    await seed(fs, locks, 'lab/b', 3, true);
    const st = new OpfsDatasetStorage({ storage: fs, locks, decodeParquet });
    const list = await st.list();
    expect(list.map((d) => [d.repoId, d.totalEpisodes, d.needsRecovery, d.episodes])).toStrictEqual(
      [
        ['lab/a', 2, false, undefined],
        ['lab/b', 3, true, undefined],
      ],
    );
    expect(list[0]?.bytes).toBeGreaterThan(0);
    const b = await st.describe('lab/b');
    expect(b?.episodes?.map((e) => [e.index, e.frames, e.tasks])).toStrictEqual([
      [0, 1, ['task 0']],
      [1, 1, ['task 1']],
      [2, 1, ['task 0']],
    ]);
    expect(await st.describe('lab/none')).toBeNull();
    expect(await st.recover('lab/b')).toMatchObject({
      state: 'recovered',
      episodes: 3,
      lostEpisode: 3,
    });
    expect((await st.describe('lab/b'))?.needsRecovery).toBe(false);

    // Đang có writer giữ khoá: không dọn được, không báo cần khôi phục.
    const store = await OpfsDatasetStore.open('lab/a', { storage: fs, locks });
    const w = createV3Writer({ store, encodeParquet, decodeParquet });
    await w.begin({ ...meta, repoId: 'lab/a' }, { resume: true });
    expect((await st.describe('lab/a'))?.needsRecovery).toBe(false);
    await expect(st.clear('lab/a')).rejects.toMatchObject({ detail: { reason: 'locked' } });
    await w.finalize();
    await st.clear('lab/a');
    await st.clear('lab/a');
    expect(await st.repoIds()).toStrictEqual(['lab/b']);
    await st.clear('lab/b');
    expect(await st.repoIds()).toStrictEqual([]);
    expect(fs.usage).toBe(0);
    expect((await st.status()).usageBytes).toBe(0);
  });
});
