// SPDX-License-Identifier: Apache-2.0
// `DatasetStorage` trên OPFS (C9 v0.2, WP-305b): liệt kê dataset trên máy cho màn Dataset, tóm tắt kèm danh
// sách episode, khôi phục, dọn. Mỗi dataset là thư mục `datasets/<namespace>/<tên>` (như `OpfsDatasetStore`).
import type {
  DatasetRecovery,
  DatasetStorage,
  DatasetSummary,
  StorageStatus,
} from '@faibotic/contracts';
import { DatasetError } from './errors.ts';
import {
  OpfsDatasetStore,
  acquireLock,
  datasetDirParts,
  datasetLockName,
  type LockManagerLike,
  type OpfsDirectory,
  type OpfsStoreOptions,
  type StorageLike,
} from './opfs-store.ts';
import type { ParquetDecode, ParquetEncode } from './parquet.ts';
import { recoverDataset, summarizeDataset } from './recovery.ts';
import { verifyDataset, type VerifyReport } from './verify.ts';

export interface OpfsStorageOptions extends OpfsStoreOptions {
  /** Có thì `describe` kèm danh sách episode và `recover` kiểm file từng episode (đọc `meta/episodes`). */
  readonly decodeParquet?: ParquetDecode;
  /** Có cùng `decodeParquet` thì `recover` cắt task thừa của episode dở khỏi `tasks.parquet`. */
  readonly encodeParquet?: ParquetEncode;
}

function isNotFound(e: unknown): boolean {
  const n = (e as { name?: unknown } | null)?.name;
  return n === 'NotFoundError' || n === 'TypeMismatchError';
}

/** Mọi dataset trong OPFS của origin. */
export class OpfsDatasetStorage implements DatasetStorage {
  constructor(private readonly options: OpfsStorageOptions = {}) {}

  private get storage(): StorageLike {
    return (
      this.options.storage ?? (globalThis.navigator as unknown as { storage: StorageLike }).storage
    );
  }

  private get locks(): LockManagerLike | null {
    if (this.options.locks !== undefined) return this.options.locks;
    return (globalThis.navigator as unknown as { locks?: LockManagerLike }).locks ?? null;
  }

  async status(): Promise<StorageStatus> {
    const [est, persisted] = await Promise.all([this.storage.estimate(), this.storage.persisted()]);
    return { usageBytes: est.usage ?? 0, quotaBytes: est.quota ?? 0, persisted };
  }

  /** `repoId` của mọi thư mục `datasets/<namespace>/<tên>`. */
  async repoIds(): Promise<string[]> {
    const root = await this.storage.getDirectory();
    let datasets: OpfsDirectory;
    try {
      datasets = await root.getDirectoryHandle('datasets');
    } catch (e) {
      if (isNotFound(e)) return [];
      throw new DatasetError('dataset.io', `mở datasets/: ${String(e)}`);
    }
    const out: string[] = [];
    for await (const ns of datasets.values()) {
      if (ns.kind !== 'directory') continue;
      for await (const ds of ns.values())
        if (ds.kind === 'directory') out.push(`${ns.name}/${ds.name}`);
    }
    return out.sort();
  }

  private open(repoId: string): Promise<OpfsDatasetStore> {
    return OpfsDatasetStore.open(repoId, this.options);
  }

  async list(): Promise<DatasetSummary[]> {
    const out: DatasetSummary[] = [];
    for (const id of await this.repoIds())
      out.push(await summarizeDataset(await this.open(id), id));
    return out;
  }

  async describe(repoId: string): Promise<DatasetSummary | null> {
    datasetDirParts(repoId);
    if (!(await this.repoIds()).includes(repoId)) return null;
    const decode = this.options.decodeParquet;
    return summarizeDataset(
      await this.open(repoId),
      repoId,
      decode === undefined ? {} : { decode },
    );
  }

  /** Khôi phục dataset chết giữa chừng (xoá episode dở, file tạm, file đánh dấu). */
  async recover(repoId: string): Promise<DatasetRecovery> {
    const { decodeParquet: decode, encodeParquet: encode } = this.options;
    return recoverDataset(await this.open(repoId), {
      ...(decode === undefined ? {} : { decode }),
      ...(encode === undefined ? {} : { encode }),
    });
  }

  /**
   * Kiểm toàn vẹn dataset đã chốt trước khi tải lên (`verifyDataset`, không có dấu ghi dở): chỉ đọc. Hỏng thì
   * `dataset.io` kèm đường dẫn file; cần `decodeParquet`.
   */
  async verify(repoId: string): Promise<VerifyReport> {
    const decode = this.options.decodeParquet;
    if (decode === undefined)
      throw new DatasetError('dataset.state', 'kiểm dataset cần decodeParquet', { repoId });
    return verifyDataset(await this.open(repoId), decode);
  }

  async clear(repoId: string): Promise<void> {
    const [, ns, name] = datasetDirParts(repoId);
    const locks = this.locks;
    const lock =
      locks === null
        ? { release: () => undefined }
        : await acquireLock(locks, datasetLockName(repoId));
    try {
      const root = await this.storage.getDirectory();
      let nsDir: OpfsDirectory;
      try {
        nsDir = await (await root.getDirectoryHandle('datasets')).getDirectoryHandle(ns as string);
      } catch (e) {
        if (isNotFound(e)) return;
        throw e;
      }
      try {
        await nsDir.removeEntry(name as string, { recursive: true });
      } catch (e) {
        if (!isNotFound(e)) throw e;
      }
      let empty = true;
      for await (const _ of nsDir.values()) {
        empty = false;
        break;
      }
      if (empty) {
        await (
          await root.getDirectoryHandle('datasets')
        )
          .removeEntry(ns as string)
          .catch(() => undefined);
      }
    } catch (e) {
      if (e instanceof DatasetError) throw e;
      throw new DatasetError('dataset.io', `xoá dataset ${repoId}: ${String(e)}`, { repoId });
    } finally {
      lock.release();
    }
  }
}
