// SPDX-License-Identifier: Apache-2.0
// Kho dataset trên OPFS (WP-305a, T3.7): `DatasetStore` ghi bằng `createSyncAccessHandle` trong worker,
// `persist()`, `StorageStatus`, từ chối ghi khi chỗ trống còn dưới ngưỡng (`dataset.quota`). Mỗi dataset là
// một thư mục `datasets/<namespace>/<tên>` dưới gốc OPFS.
//
// Ghi nguyên tử (WP-305b, C9 v0.2). Ba cách, chọn cách đầu tiên trình duyệt có:
// 1. `writable`: `createWritable()` rồi `close()`. Trình duyệt ghi vào file hoán đổi (`<tên>.crswap` trên
//    Chrome) và chỉ thay file khi `close`, theo chuẩn File System. Nhanh nhất khi đo (tools/spikes/codec,
//    run-opfs.sh).
// 2. `swap`: sync access handle ghi `<tên>.faibotic-tmp`, `flush`, rồi `move()` đè lên file đích.
// 3. `inplace`: cắt về 0 rồi ghi tại chỗ; KHÔNG nguyên tử, chỉ dùng khi trình duyệt không có hai cách trên
//    (`atomic` = false để bên gọi biết).
// File tạm của cách 1 và 2 còn sót sau crash được `recoverDataset` xoá.
// Khoá độc quyền mỗi dataset bằng Web Locks (`navigator.locks`): giữa các tab, trình duyệt tự nhả khi tab chết.
//
// Chỉ dùng phần API OPFS khai ở `OpfsDirectory`/`OpfsFile` để test Node chạy được bằng bản giả.
import type { DatasetStore, DatasetStoreLock, StorageStatus } from '@faibotic/contracts';
import { DatasetError } from './errors.ts';
import { TEMP_SUFFIXES, isDatasetPath } from './layout.ts';

/** Cách ghi file của `OpfsDatasetStore` (xem đầu file). */
export type OpfsWriteMethod = 'writable' | 'swap' | 'inplace';

/** Phần `LockManager` cần dùng. */
export interface LockManagerLike {
  request(
    name: string,
    options: { ifAvailable: true },
    callback: (lock: unknown) => Promise<void>,
  ): Promise<void>;
}

/** Tên Web Lock của một dataset. */
export function datasetLockName(repoId: string): string {
  return `faibotic-dataset:${repoId}`;
}

/** Thời gian thử lại khi khoá vừa được nhả (Web Locks nhả bất đồng bộ sau `release()`). */
export const LOCK_RETRY_MS = 250;

/**
 * Xin khoá `name`, không xếp hàng: bận thì thử lại trong `LOCK_RETRY_MS` (khoá vừa nhả ở cùng tab), quá thì
 * `dataset.state` (`detail.reason = 'locked'`). Khoá giữ tới `release()` hoặc tới khi tab/worker chết.
 */
export async function acquireLock(locks: LockManagerLike, name: string): Promise<DatasetStoreLock> {
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  const tryOnce = (): Promise<boolean> =>
    new Promise<boolean>((resolve, reject) => {
      locks
        .request(name, { ifAvailable: true }, (lock) => {
          resolve(lock !== null);
          return lock === null ? Promise.resolve() : held;
        })
        .catch(reject);
    });
  const deadline = Date.now() + LOCK_RETRY_MS;
  let got = await tryOnce();
  while (!got && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 25));
    got = await tryOnce();
  }
  if (!got) {
    throw new DatasetError('dataset.state', `dataset đang được ghi ở nơi khác (${name})`, {
      reason: 'locked',
    });
  }
  let done = false;
  return {
    release(): void {
      if (done) return;
      done = true;
      release();
    },
  };
}

/** Ngưỡng chỗ trống mặc định: dưới 500 MB thì từ chối ghi (PLAN WP-305a). */
export const DEFAULT_MIN_FREE_BYTES = 500 * 1024 * 1024;

/** Phần `FileSystemSyncAccessHandle` cần dùng. */
export interface OpfsSyncHandle {
  truncate(size: number): void;
  write(data: Uint8Array, options?: { at?: number }): number;
  flush(): void;
  close(): void;
}

/** Phần `FileSystemWritableFileStream` cần dùng (đường dự phòng ngoài worker). */
export interface OpfsWritable {
  write(data: Uint8Array): Promise<void>;
  close(): Promise<void>;
  /** Bỏ mọi thay đổi, file đích giữ bản cũ. */
  abort?(reason?: unknown): Promise<void>;
}

/** Phần `FileSystemFileHandle` cần dùng. */
export interface OpfsFile {
  readonly kind: 'file';
  readonly name: string;
  getFile(): Promise<{ readonly size: number; arrayBuffer(): Promise<ArrayBuffer> }>;
  createSyncAccessHandle?: () => Promise<OpfsSyncHandle>;
  createWritable?: () => Promise<OpfsWritable>;
  /** Đổi tên trong cùng thư mục, đè file đích (Chrome, Firefox). */
  move?: (dir: OpfsDirectory, name: string) => Promise<void>;
}

/** Phần `FileSystemDirectoryHandle` cần dùng. */
export interface OpfsDirectory {
  readonly kind: 'directory';
  readonly name: string;
  getDirectoryHandle(name: string, options?: { create?: boolean }): Promise<OpfsDirectory>;
  getFileHandle(name: string, options?: { create?: boolean }): Promise<OpfsFile>;
  removeEntry(name: string, options?: { recursive?: boolean }): Promise<void>;
  values(): AsyncIterable<OpfsDirectory | OpfsFile>;
}

/** Phần `StorageManager` cần dùng. */
export interface StorageLike {
  estimate(): Promise<{ usage?: number; quota?: number }>;
  persisted(): Promise<boolean>;
  /** Chỉ có ở luồng chính (không có trong worker). */
  persist?(): Promise<boolean>;
  getDirectory(): Promise<OpfsDirectory>;
}

export interface OpfsStoreOptions {
  /** Mặc định `navigator.storage`. */
  readonly storage?: StorageLike;
  /** Chỗ trống tối thiểu phải còn sau khi ghi; mặc định 500 MB. */
  readonly minFreeBytes?: number;
  /** Ép một cách ghi (test, bài thử); mặc định chọn cách nguyên tử đầu tiên có (xem đầu file). */
  readonly writeMethod?: OpfsWriteMethod;
  /** Mặc định `navigator.locks`; không có thì kho không khoá. */
  readonly locks?: LockManagerLike | null;
}

function isNotFound(e: unknown): boolean {
  return (
    typeof e === 'object' &&
    e !== null &&
    ((e as { name?: unknown }).name === 'NotFoundError' ||
      (e as { name?: unknown }).name === 'TypeMismatchError')
  );
}

function splitPath(path: string): string[] {
  const parts = path.split('/').filter((p) => p !== '');
  if (parts.length === 0 || parts.some((p) => p === '.' || p === '..'))
    throw new DatasetError('dataset.io', `đường dẫn không hợp lệ: ${path}`);
  return parts;
}

/** Thư mục OPFS của một dataset: `datasets/<namespace>/<tên>`. */
export function datasetDirParts(repoId: string): string[] {
  const parts = repoId.split('/');
  if (parts.length !== 2 || parts.some((p) => !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(p)))
    throw new DatasetError('dataset.meta_invalid', `repoId không hợp lệ: ${repoId}`);
  return ['datasets', ...parts];
}

function defaultStorage(): StorageLike {
  return (globalThis.navigator as unknown as { storage: StorageLike }).storage;
}

function defaultLocks(): LockManagerLike | null {
  const locks = (globalThis.navigator as unknown as { locks?: LockManagerLike } | undefined)?.locks;
  return locks ?? null;
}

/** `DatasetStore` trên OPFS, gốc là thư mục của một dataset. */
export class OpfsDatasetStore implements DatasetStore {
  /** Cách ghi lần cuối dùng (để báo cáo, test). */
  lastWriteMethod: OpfsWriteMethod | null = null;

  private constructor(
    readonly repoId: string,
    private readonly root: OpfsDirectory,
    private readonly storage: StorageLike,
    /** Phần trống tối thiểu kho luôn giữ lại (`write` từ chối khi chạm ngưỡng); recorder cộng vào khi kiểm chỗ. */
    readonly minFreeBytes: number,
    private readonly method: OpfsWriteMethod | undefined,
    private readonly locks: LockManagerLike | null,
  ) {}

  /** Mở (tạo nếu chưa có) thư mục dataset `repoId`. */
  static async open(repoId: string, options: OpfsStoreOptions = {}): Promise<OpfsDatasetStore> {
    const storage = options.storage ?? defaultStorage();
    let dir = await storage.getDirectory();
    for (const p of datasetDirParts(repoId))
      dir = await dir.getDirectoryHandle(p, { create: true });
    return new OpfsDatasetStore(
      repoId,
      dir,
      storage,
      options.minFreeBytes ?? DEFAULT_MIN_FREE_BYTES,
      options.writeMethod,
      options.locks === undefined ? defaultLocks() : options.locks,
    );
  }

  /** Ghi có nguyên tử không (trình duyệt có `createWritable` hoặc `move`). Biết sau lần ghi đầu. */
  get atomic(): boolean | null {
    return this.lastWriteMethod === null ? null : this.lastWriteMethod !== 'inplace';
  }

  /** Khoá độc quyền dataset (Web Locks). Không có `navigator.locks` thì khoá rỗng. */
  async lock(): Promise<DatasetStoreLock> {
    if (this.locks === null) return { release: () => undefined };
    return acquireLock(this.locks, datasetLockName(this.repoId));
  }

  /** Dung lượng và trạng thái lưu bền của cả origin. */
  async status(): Promise<StorageStatus> {
    const [est, persisted] = await Promise.all([this.storage.estimate(), this.storage.persisted()]);
    return { usageBytes: est.usage ?? 0, quotaBytes: est.quota ?? 0, persisted };
  }

  /** Xin lưu bền (trình duyệt không tự xoá khi thiếu chỗ). Trả `true` nếu đã được cấp. */
  async persist(): Promise<boolean> {
    if (await this.storage.persisted()) return true;
    // Worker không có `persist()`: luồng chính phải xin; ở đây chỉ báo trạng thái.
    if (this.storage.persist === undefined) return false;
    return this.storage.persist();
  }

  private async dirOf(parts: readonly string[], create: boolean): Promise<OpfsDirectory | null> {
    let dir = this.root;
    for (const p of parts) {
      try {
        dir = await dir.getDirectoryHandle(p, { create });
      } catch (e) {
        if (!create && isNotFound(e)) return null;
        throw new DatasetError('dataset.io', `mở thư mục ${p}: ${String(e)}`);
      }
    }
    return dir;
  }

  async write(path: string, data: Uint8Array): Promise<void> {
    const parts = splitPath(path);
    const name = parts.pop() as string;
    const est = await this.storage.estimate();
    const free = (est.quota ?? 0) - (est.usage ?? 0);
    if (free - data.byteLength < this.minFreeBytes) {
      throw new DatasetError(
        'dataset.quota',
        `còn ${Math.max(0, Math.floor(free / 1048576))} MB trống, cần giữ ít nhất ${Math.floor(this.minFreeBytes / 1048576)} MB sau khi ghi ${path} (${data.byteLength} byte)`,
      );
    }
    const dir = (await this.dirOf(parts, true)) as OpfsDirectory;
    try {
      const file = await dir.getFileHandle(name, { create: true });
      const method = this.method ?? pickMethod(file);
      this.lastWriteMethod = method;
      if (method === 'writable') await writeWritable(file, data);
      else if (method === 'swap') {
        const tmp = await dir.getFileHandle(`${name}${TEMP_SUFFIXES[0]}`, { create: true });
        try {
          await writeSync(tmp, data);
          if (tmp.move === undefined) throw new Error('trình duyệt không có FileSystemHandle.move');
          await tmp.move(dir, name);
        } catch (e) {
          await dir.removeEntry(`${name}${TEMP_SUFFIXES[0]}`).catch(() => undefined);
          throw e;
        }
      } else await writeSync(file, data);
    } catch (e) {
      if (e instanceof DatasetError) throw e;
      const quota =
        typeof e === 'object' &&
        e !== null &&
        (e as { name?: unknown }).name === 'QuotaExceededError';
      throw new DatasetError(quota ? 'dataset.quota' : 'dataset.io', `ghi ${path}: ${String(e)}`);
    }
  }

  async read(path: string): Promise<Uint8Array | null> {
    const parts = splitPath(path);
    const name = parts.pop() as string;
    const dir = await this.dirOf(parts, false);
    if (dir === null) return null;
    try {
      const file = await (await dir.getFileHandle(name)).getFile();
      return new Uint8Array(await file.arrayBuffer());
    } catch (e) {
      if (isNotFound(e)) return null;
      throw new DatasetError('dataset.io', `đọc ${path}: ${String(e)}`);
    }
  }

  async remove(path: string): Promise<void> {
    const parts = splitPath(path);
    const name = parts.pop() as string;
    const dir = await this.dirOf(parts, false);
    if (dir === null) return;
    try {
      await dir.removeEntry(name);
    } catch (e) {
      if (isNotFound(e)) return;
      throw new DatasetError('dataset.io', `xoá ${path}: ${String(e)}`);
    }
    await this.pruneEmpty(parts);
  }

  /**
   * Xoá các thư mục cha vừa rỗng (từ trong ra, không tới gốc dataset): sau khi khôi phục hay `finalize` không còn
   * `.faibotic/` hay `chunk-XXX/` rỗng ngoài bố cục v3.0. Chỉ xoá thư mục rỗng (`removeEntry` không đệ quy); lỗi
   * bỏ qua vì file đã xoá xong.
   */
  private async pruneEmpty(parts: readonly string[]): Promise<void> {
    for (let n = parts.length; n > 0; n--) {
      const parent = await this.dirOf(parts.slice(0, n - 1), false).catch(() => null);
      const dir = await this.dirOf(parts.slice(0, n), false).catch(() => null);
      if (parent === null || dir === null) return;
      for await (const _ of dir.values()) return;
      try {
        await parent.removeEntry(parts[n - 1] as string);
      } catch {
        return;
      }
    }
  }

  /** Cỡ (byte) mọi file dưới `prefix`, không đọc nội dung. */
  async sizes(prefix = ''): Promise<Map<string, number>> {
    const out = new Map<string, number>();
    const walk = async (dir: OpfsDirectory, base: string): Promise<void> => {
      for await (const e of dir.values()) {
        const rel = base === '' ? e.name : `${base}/${e.name}`;
        if (e.kind === 'directory') await walk(e, rel);
        else if (rel.startsWith(prefix)) out.set(rel, (await e.getFile()).size);
      }
    };
    await walk(this.root, '');
    return out;
  }

  async list(prefix: string): Promise<string[]> {
    const out: string[] = [];
    const walk = async (dir: OpfsDirectory, base: string): Promise<void> => {
      for await (const e of dir.values()) {
        const rel = base === '' ? e.name : `${base}/${e.name}`;
        if (e.kind === 'directory') await walk(e, rel);
        else out.push(rel);
      }
    };
    await walk(this.root, '');
    return out.filter((p) => p.startsWith(prefix)).sort();
  }
}

/** Cách nguyên tử đầu tiên file này có. */
function pickMethod(file: OpfsFile): OpfsWriteMethod {
  if (file.createWritable !== undefined) return 'writable';
  if (file.createSyncAccessHandle !== undefined && file.move !== undefined) return 'swap';
  if (file.createSyncAccessHandle !== undefined) return 'inplace';
  throw new Error('trình duyệt không có createWritable lẫn createSyncAccessHandle');
}

/** `createWritable` → ghi → `close` (thay file nguyên tử); lỗi thì `abort`, file giữ bản cũ. */
async function writeWritable(file: OpfsFile, data: Uint8Array): Promise<void> {
  if (file.createWritable === undefined) throw new Error('không có createWritable');
  const w = await file.createWritable();
  try {
    await w.write(data);
  } catch (e) {
    await w.abort?.(e).catch(() => undefined);
    throw e;
  }
  await w.close();
}

/** Sync access handle: cắt về 0, ghi hết, `flush`. */
async function writeSync(file: OpfsFile, data: Uint8Array): Promise<void> {
  if (file.createSyncAccessHandle === undefined) throw new Error('không có createSyncAccessHandle');
  const h = await file.createSyncAccessHandle();
  try {
    h.truncate(0);
    let at = 0;
    while (at < data.byteLength) at += h.write(data.subarray(at), { at });
    h.flush();
  } finally {
    h.close();
  }
}

/**
 * Mọi file của dataset dưới `prefix` ra bộ nhớ (test e2e đưa cho Python đọc); bỏ file nội bộ `.faibotic/` và
 * file tạm của kho.
 */
export async function exportDatasetFiles(
  store: DatasetStore,
  prefix = '',
): Promise<Record<string, Uint8Array>> {
  const out: Record<string, Uint8Array> = {};
  for (const p of (await store.list(prefix)).filter(isDatasetPath)) {
    const data = await store.read(p);
    if (data !== null) out[p] = data;
  }
  return out;
}
