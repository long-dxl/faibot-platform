// SPDX-License-Identifier: Apache-2.0
// Dataset trên máy (OPFS `datasets/<namespace>/<tên>`) cho màn Dataset và Ghi dữ liệu (C9 v0.2 `DatasetStorage`,
// PLAN 3.13): liệt kê, xem trước rồi khôi phục dataset chết giữa chừng, dọn, danh sách file để tải lên (không gồm
// `.faibotic/`). Mã đọc/ghi dataset (`@faibotic/lerobot-compat/dataset-v3`) chỉ nạp lười khi cần, để phần tải
// ban đầu không kéo bộ ghi parquet và video.
import type {
  DatasetRecovery,
  DatasetStore,
  DatasetSummary,
  UploadFile,
} from '@faibotic/contracts';
import type * as DatasetV3Module from '@faibotic/lerobot-compat/dataset-v3';

/** Điều sẽ xảy ra nếu khôi phục bây giờ, đọc trước khi người dùng xác nhận (không xoá gì). */
export interface RecoveryPreview {
  /** Episode đã chốt còn nguyên sau khi khôi phục. */
  readonly kept: number;
  /** Chỉ số episode đang ghi hoặc đang lưu lúc tab đóng, sẽ bị loại; `null` khi không có. */
  readonly lostEpisode: number | null;
  /**
   * Có mặt khi kho không có dấu ghi dở, chưa chốt episode nào mà có file dataset (`dataset.state`
   * `unknown_layout` ở lerobot-compat): khôi phục sẽ từ chối và không xoá gì.
   */
  readonly unknownLayout?: true;
}

/** Phần dataset trên máy mà Platform dùng. */
export interface DiskStorage {
  list(): Promise<DatasetSummary[]>;
  preview(repoId: string): Promise<RecoveryPreview>;
  recover(repoId: string): Promise<DatasetRecovery>;
  clear(repoId: string): Promise<void>;
  /**
   * Kiểm toàn vẹn cả dataset trước khi tải lên (`verifyDataset` của lerobot-compat, chỉ đọc): hỏng thì ném
   * `dataset.io` kèm `detail.path` của file hỏng.
   */
  verify(repoId: string): Promise<void>;
  /** File của dataset để tải lên: bố cục LeRobot v3.0, không có `.faibotic/` và file tạm. */
  files(repoId: string): Promise<string[]>;
  /** Nội dung các file `paths` của dataset, để tải lên (C10 `UploadFile`). Thiếu file thì ném `dataset.io`. */
  contents(repoId: string, paths: readonly string[]): Promise<UploadFile[]>;
}

/** Đọc một file của dataset thành `Blob`; `null` khi không có. */
export type BlobReader = (repoId: string, path: string) => Promise<Blob | null>;

/** Phần file đánh dấu và `info.json` cần cho xem trước (cùng tên trường với lerobot-compat). */
export interface PreviewInput {
  readonly marker: {
    readonly phase: 'idle' | 'recording' | 'saving';
    readonly episode: number;
  } | null;
  readonly totalEpisodes: number;
  /** Số file dataset (không tính `meta/info.json`, `.faibotic/`, file tạm) trong kho; chỉ cần khi chưa chốt gì. */
  readonly datasetFiles?: number;
}

/**
 * Episode nào bị loại nếu khôi phục: cùng quy tắc với `recoverDataset` của lerobot-compat (test đối chiếu hai
 * bên trên cùng kho). File đánh dấu ghi episode đang mở hoặc đang lưu; episode chưa chốt (≥ số đã chốt) bị loại.
 */
export function previewRecovery(p: PreviewInput): RecoveryPreview {
  const k = p.totalEpisodes;
  const m = p.marker;
  const lostEpisode =
    m !== null && m.phase !== 'idle' && (m.episode >= k || m.episode < 0)
      ? Math.max(m.episode, k)
      : null;
  if (m === null && k === 0 && (p.datasetFiles ?? 0) > 0)
    return { kept: 0, lostEpisode: null, unknownLayout: true };
  return { kept: k, lostEpisode };
}

type DatasetV3 = typeof DatasetV3Module;

/** Phần `DatasetStorage` (cộng `recover`) mà Platform gọi; bản OPFS là `OpfsDatasetStorage` của lerobot-compat. */
export interface StorageOps {
  list(): Promise<DatasetSummary[]>;
  recover(repoId: string): Promise<DatasetRecovery>;
  clear(repoId: string): Promise<void>;
  verify(repoId: string): Promise<unknown>;
}

/**
 * Kho dataset: `storage` cho liệt kê, khôi phục, dọn; `open` mở một dataset để đọc (xem trước, danh sách file).
 * `blob` đọc file không chép vào bộ nhớ (OPFS trả `File` nằm trên đĩa); không có thì đọc qua `DatasetStore.read`.
 */
export function diskOn(
  lib: () => Promise<DatasetV3>,
  open: (lib: DatasetV3, repoId: string) => Promise<DatasetStore>,
  storage: (lib: DatasetV3) => Promise<StorageOps>,
  blob?: BlobReader,
): DiskStorage {
  return {
    list: async () => (await storage(await lib())).list(),
    preview: async (repoId) => {
      const l = await lib();
      const store = await open(l, repoId);
      const [marker, info] = await Promise.all([l.readMarker(store), l.readInfo(store)]);
      const totalEpisodes = info?.total_episodes ?? 0;
      // Cùng điều kiện `unknown_layout` của `recoverDataset`: chỉ đếm file khi không có dấu và chưa chốt gì.
      const datasetFiles =
        marker === null && totalEpisodes === 0
          ? (await store.list('')).filter((f) => l.isDatasetPath(f) && f !== l.INFO_PATH).length
          : 0;
      return previewRecovery({ marker, totalEpisodes, datasetFiles });
    },
    recover: async (repoId) => (await storage(await lib())).recover(repoId),
    clear: async (repoId) => (await storage(await lib())).clear(repoId),
    verify: async (repoId) => {
      await (await storage(await lib())).verify(repoId);
    },
    files: async (repoId) => {
      const l = await lib();
      return l.datasetFiles(await open(l, repoId));
    },
    contents: async (repoId, paths) => {
      const read: BlobReader =
        blob ??
        (async (id, path) => {
          const l = await lib();
          const data = await (await open(l, id)).read(path);
          return data === null ? null : new Blob([data as Uint8Array<ArrayBuffer>]);
        });
      const out: UploadFile[] = [];
      for (const path of paths) {
        const content = await read(repoId, path);
        if (content === null)
          throw Object.assign(new Error(`thiếu file ${path}`), {
            code: 'dataset.io',
            detail: { path },
          });
        out.push({ path, content });
      }
      return out;
    },
  };
}

/**
 * Đọc file dataset trong OPFS thành `File` (dữ liệu nằm trên đĩa, trình duyệt đọc dần khi gửi), không chép cả
 * dataset vào bộ nhớ. Thư mục theo `datasetDirParts` của lerobot-compat.
 */
function opfsBlob(lib: () => Promise<DatasetV3>, storage: StorageManager): BlobReader {
  return async (repoId, path) => {
    let dir = await storage.getDirectory();
    try {
      for (const p of (await lib()).datasetDirParts(repoId)) dir = await dir.getDirectoryHandle(p);
      const parts = path.split('/');
      const name = parts.pop() as string;
      for (const p of parts) dir = await dir.getDirectoryHandle(p);
      return await (await dir.getFileHandle(name)).getFile();
    } catch (e) {
      if (e instanceof DOMException && e.name === 'NotFoundError') return null;
      throw e;
    }
  };
}

/**
 * Dataset trong OPFS của trình duyệt; `null` khi trình duyệt không có OPFS. Khôi phục cần đọc và ghi parquet (kiểm
 * file từng episode, cắt task của episode dở khỏi `tasks.parquet`), nên `OpfsDatasetStorage` nhận cả
 * `decodeParquet` và `encodeParquet`; parquet-wasm chỉ nạp khi cần.
 */
export function opfsDisk(): DiskStorage | null {
  const storage = (globalThis as { navigator?: { storage?: { getDirectory?: unknown } } }).navigator
    ?.storage;
  if (typeof storage?.getDirectory !== 'function') return null;
  const lib = () => import('@faibotic/lerobot-compat/dataset-v3');
  let shared: Promise<StorageOps> | null = null;
  const make = async (l: DatasetV3): Promise<StorageOps> => {
    const [pq, wasm] = await Promise.all([
      import('parquet-wasm'),
      import('parquet-wasm/esm/parquet_wasm_bg.wasm?url'),
    ]);
    await pq.default({ module_or_path: wasm.default });
    return new l.OpfsDatasetStorage({
      decodeParquet: l.parquetDecoder(pq),
      encodeParquet: l.parquetEncoder(pq),
    });
  };
  return diskOn(
    lib,
    (l, repoId) => l.OpfsDatasetStore.open(repoId),
    (l) => {
      shared ??= make(l).catch((e: unknown) => {
        shared = null;
        throw e;
      });
      return shared;
    },
    opfsBlob(lib, storage as StorageManager),
  );
}

/**
 * Xin trình duyệt giữ dữ liệu khi thiếu chỗ (`navigator.storage.persist()`), gọi ngay sau một thao tác của người
 * dùng (mở dataset). Trả `true` khi đã được giữ, `false` khi bị từ chối, `null` khi trình duyệt không hỗ trợ.
 */
export async function requestPersist(
  storage: { persisted?: () => Promise<boolean>; persist?: () => Promise<boolean> } | undefined = (
    globalThis as { navigator?: { storage?: StorageManager } }
  ).navigator?.storage,
): Promise<boolean | null> {
  if (storage?.persist === undefined) return null;
  try {
    if ((await storage.persisted?.()) === true) return true;
    return await storage.persist();
  } catch {
    return false;
  }
}
