// SPDX-License-Identifier: Apache-2.0
// Nhật ký ghi của Platform dựng từ sự kiện `runtime.record` (C5): episode trong phiên (đang ghi, đang lưu, đã
// lưu, đã bỏ kèm lý do) và danh sách dataset trên máy cho màn Dataset. Hàm thuần, test không cần worker.
// Danh sách dataset ở đây là bản tạm: khi C9 v0.2 có `DatasetStorage` (danh sách episode, dọn kho) thì màn
// Dataset đọc từ kho thật, phần `datasets` của file này chỉ còn giữ trạng thái tải lên.
import type { CameraConfig, ContractError, DatasetHandle } from '@faibotic/contracts';
import type { RecordStatus } from './record.ts';

/** Kết cục một episode trong phiên. */
export type TakeOutcome = 'recording' | 'saving' | 'saved' | 'discarded';

export interface TakeLog {
  readonly repoId: string;
  readonly index: number;
  readonly task: string;
  readonly frames: number;
  readonly outcome: TakeOutcome;
  /** Lý do runtime bỏ episode; không có khi người dùng tự bỏ. */
  readonly reason?: ContractError;
}

export interface SavedEpisode {
  readonly index: number;
  readonly task: string;
  readonly frames: number;
}

/** Chế độ của repo trên Hugging Face. */
export type RepoVisibility = 'private' | 'public';

export type UploadState =
  | { readonly state: 'idle' }
  | { readonly state: 'uploading'; readonly pct: number }
  | {
      readonly state: 'done';
      /** Chế độ repo trên Hub đọc sau khi tải lên; `null` khi không đọc được. */
      readonly visibility?: RepoVisibility | null;
    }
  | { readonly state: 'error'; readonly error: ContractError };

export interface DatasetEntry {
  readonly repoId: string;
  readonly fps: number;
  readonly cameras: readonly CameraConfig[];
  readonly episodes: readonly SavedEpisode[];
  /** Đã chốt (`finalizeDataset`): đọc được bằng LeRobot, tải lên được. */
  readonly finalized: boolean;
  readonly files: readonly string[];
  readonly upload: UploadState;
}

export interface RecordLog {
  readonly takes: readonly TakeLog[];
  readonly datasets: readonly DatasetEntry[];
}

export const EMPTY_LOG: RecordLog = { takes: [], datasets: [] };

/** Ước lượng byte mỗi khung (parquet cộng video H.264 khoảng 0,03 byte/điểm ảnh). */
export function bytesPerFrame(cameras: readonly CameraConfig[]): number {
  return 160 + cameras.reduce((s, c) => s + c.width * c.height * 0.03, 0);
}

/** Ước lượng dung lượng một dataset trên máy. */
export function datasetBytes(d: DatasetEntry): number {
  const frames = d.episodes.reduce((s, e) => s + e.frames, 0);
  return frames * bytesPerFrame(d.cameras);
}

function patchTake(log: RecordLog, repoId: string, index: number, p: Partial<TakeLog>): RecordLog {
  return {
    ...log,
    takes: log.takes.map((t) => (t.repoId === repoId && t.index === index ? { ...t, ...p } : t)),
  };
}

function patchDataset(log: RecordLog, repoId: string, p: (d: DatasetEntry) => DatasetEntry) {
  return { ...log, datasets: log.datasets.map((d) => (d.repoId === repoId ? p(d) : d)) };
}

/** Thêm dataset vừa mở (giữ nguyên nếu đã có cùng `repoId`). */
export function openedDataset(
  log: RecordLog,
  repoId: string,
  fps: number,
  cameras: readonly CameraConfig[],
): RecordLog {
  if (log.datasets.some((d) => d.repoId === repoId)) return log;
  const entry: DatasetEntry = {
    repoId,
    fps,
    cameras,
    episodes: [],
    finalized: false,
    files: [],
    upload: { state: 'idle' },
  };
  return { ...log, datasets: [entry, ...log.datasets] };
}

/** Ghi tiếp (`resume`) một dataset: mở lại để ghi, chưa chốt, bỏ trạng thái tải lên cũ. */
export function resumedDataset(
  log: RecordLog,
  repoId: string,
  fps: number,
  cameras: readonly CameraConfig[],
): RecordLog {
  return patchDataset(openedDataset(log, repoId, fps, cameras), repoId, (d) => ({
    ...d,
    finalized: false,
    upload: { state: 'idle' },
  }));
}

/** Dataset đã chốt. */
export function finalizedDataset(log: RecordLog, h: DatasetHandle): RecordLog {
  return patchDataset(log, h.repoId, (d) => ({ ...d, finalized: true, files: h.files }));
}

export function removedDataset(log: RecordLog, repoId: string): RecordLog {
  return {
    takes: log.takes.filter((t) => t.repoId !== repoId),
    datasets: log.datasets.filter((d) => d.repoId !== repoId),
  };
}

export function uploadChanged(log: RecordLog, repoId: string, upload: UploadState): RecordLog {
  return patchDataset(log, repoId, (d) => ({ ...d, upload }));
}

/**
 * Cập nhật nhật ký theo một `RecordStatus` mới. `task` là việc người dùng vừa nhập cho episode sắp mở
 * (Platform đặt trước khi gọi `startRecord`, vì sự kiện có thể tới trước khi lời gọi trả về).
 */
export function applyStatus(
  log: RecordLog,
  prev: RecordStatus | null,
  next: RecordStatus,
  task: string,
): RecordLog {
  const repo = next.repoId ?? prev?.repoId ?? null;
  if (repo === null) return log;
  const prevIdx = prev?.episodeIndex ?? null;
  let out = log;

  // Episode trước đó đang ghi mà giờ không còn ghi, cũng không chuyển sang lưu: đã bị bỏ.
  if (
    prev?.phase === 'recording' &&
    prevIdx !== null &&
    !(next.phase === 'recording' && next.episodeIndex === prevIdx) &&
    !(next.phase === 'saving' && next.episodeIndex === prevIdx)
  ) {
    out = patchTake(out, repo, prevIdx, {
      outcome: 'discarded',
      ...(next.error ? { reason: next.error } : {}),
    });
  }

  if (next.phase === 'recording' && next.episodeIndex !== null) {
    const exists = out.takes.some((t) => t.repoId === repo && t.index === next.episodeIndex);
    if (!exists || prev?.phase !== 'recording' || prevIdx !== next.episodeIndex) {
      const take: TakeLog = {
        repoId: repo,
        index: next.episodeIndex,
        task,
        frames: next.frames,
        outcome: 'recording',
      };
      // Chỉ số episode được dùng lại sau khi bỏ: thay mục cũ đã bỏ bằng lượt ghi mới.
      out = {
        ...out,
        takes: [
          ...out.takes.filter((t) => !(t.repoId === repo && t.index === next.episodeIndex)),
          take,
        ],
      };
    } else {
      out = patchTake(out, repo, next.episodeIndex, { frames: next.frames });
    }
  } else if (next.phase === 'saving' && next.episodeIndex !== null) {
    out = patchTake(out, repo, next.episodeIndex, { outcome: 'saving' });
  }

  const ep = next.lastEpisode;
  if (ep !== undefined && ep.index !== prev?.lastEpisode?.index) {
    const take = out.takes.find((t) => t.repoId === repo && t.index === ep.index);
    out = patchTake(out, repo, ep.index, { outcome: 'saved', frames: ep.frames });
    out = patchDataset(out, repo, (d) =>
      d.episodes.some((e) => e.index === ep.index)
        ? d
        : {
            ...d,
            episodes: [
              ...d.episodes,
              { index: ep.index, task: take?.task ?? '', frames: ep.frames },
            ],
          },
    );
  }
  return out;
}
