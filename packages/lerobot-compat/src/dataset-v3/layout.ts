// SPDX-License-Identifier: Apache-2.0
// Bố cục thư mục và hằng của dataset v3.0 theo lerobot 0.6.1 (`datasets/utils.py`, `dataset_metadata.py`).

/** `DEFAULT_CHUNK_SIZE`: số file tối đa mỗi thư mục chunk. */
export const CHUNKS_SIZE = 1000;
/** `DEFAULT_DATA_FILE_SIZE_IN_MB`. */
export const DATA_FILES_SIZE_IN_MB = 100;
/** `DEFAULT_VIDEO_FILE_SIZE_IN_MB`. */
export const VIDEO_FILES_SIZE_IN_MB = 200;

export const INFO_PATH = 'meta/info.json';
export const STATS_PATH = 'meta/stats.json';
export const TASKS_PATH = 'meta/tasks.parquet';
/** Mẫu đường dẫn ghi vào `info.json` (định dạng `str.format` của Python). */
export const DATA_PATH_TEMPLATE = 'data/chunk-{chunk_index:03d}/file-{file_index:03d}.parquet';
export const VIDEO_PATH_TEMPLATE =
  'videos/{video_key}/chunk-{chunk_index:03d}/file-{file_index:03d}.mp4';

const pad3 = (n: number): string => String(n).padStart(3, '0');

/** Chỉ số chunk/file của file thứ `n` (0, 1, …) theo `update_chunk_file_indices`. */
export function chunkFile(n: number): { chunk: number; file: number } {
  return { chunk: Math.floor(n / CHUNKS_SIZE), file: n % CHUNKS_SIZE };
}

/** `data/chunk-XXX/file-YYY.parquet`. */
export function dataPath(chunk: number, file: number): string {
  return `data/chunk-${pad3(chunk)}/file-${pad3(file)}.parquet`;
}

/** `meta/episodes/chunk-XXX/file-YYY.parquet` (`DEFAULT_EPISODES_PATH`). */
export function episodesPath(chunk: number, file: number): string {
  return `meta/episodes/chunk-${pad3(chunk)}/file-${pad3(file)}.parquet`;
}

/** `videos/<key>/chunk-XXX/file-YYY.mp4`. */
export function videoPath(key: string, chunk: number, file: number): string {
  return `videos/${key}/chunk-${pad3(chunk)}/file-${pad3(file)}.mp4`;
}

/** Thư mục file nội bộ của writer trong gốc dataset (file đánh dấu); không thuộc dataset, không upload. */
export const INTERNAL_DIR = '.faibotic/';

/** Hậu tố file tạm của kho: của cách ghi `swap` và file hoán đổi của Chrome cho `createWritable`. */
export const TEMP_SUFFIXES = ['.faibotic-tmp', '.crswap'] as const;

/** Đường dẫn là file tạm của kho (không thuộc dataset). */
export function isTempPath(path: string): boolean {
  return TEMP_SUFFIXES.some((s) => path.endsWith(s));
}

const V3_RE =
  /^(?:meta\/(?:info\.json|stats\.json|tasks\.parquet)|(?:data|meta\/episodes)\/chunk-\d{3,}\/file-\d{3,}\.parquet|videos\/[^/]+\/chunk-\d{3,}\/file-\d{3,}\.mp4)$/;

/**
 * File đúng bố cục v3.0 của LeRobot 0.6.1: `meta/info.json`, `meta/stats.json`, `meta/tasks.parquet`,
 * `data|meta/episodes/chunk-XXX/file-YYY.parquet`, `videos/<khoá>/chunk-XXX/file-YYY.mp4`. Chỉ các file này lên Hub
 * (ADR 0002).
 */
export function isV3Path(path: string): boolean {
  return V3_RE.test(path);
}

/** Đường dẫn thuộc dataset (không phải file nội bộ hay file tạm); có thể là file lạ ngoài bố cục v3.0 (README…). */
export function isDatasetPath(path: string): boolean {
  return !path.startsWith(INTERNAL_DIR) && !isTempPath(path);
}

const FILE_RE = /^(?:data|meta\/episodes|videos\/[^/]+)\/chunk-(\d+)\/file-(\d+)\.(?:parquet|mp4)$/;

/** Chỉ số file (chunk·1000 + file) của một file dữ liệu/episodes/video; tên lạ thì `null`. */
export function fileOrdinal(path: string): number | null {
  const m = FILE_RE.exec(path);
  if (m === null) return null;
  return Number(m[1]) * CHUNKS_SIZE + Number(m[2]);
}
