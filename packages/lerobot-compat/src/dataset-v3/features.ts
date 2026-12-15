// SPDX-License-Identifier: Apache-2.0
// Đặc trưng của dataset: kiểm `FeatureSpec`, thêm 5 cột mặc định như `DEFAULT_FEATURES`,
// và dựng schema `datasets.Features` (metadata `huggingface` của parquet) như `get_hf_features_from_features`.
import type { FeatureDef, FeatureSpec } from '@faibotic/contracts';
import { DatasetError } from './errors.ts';
import { IMAGES_PREFIX, type VideoFeature } from './video.ts';

/** `DEFAULT_FEATURES` của LeRobot 0.6.1, theo đúng thứ tự. */
export const DEFAULT_FEATURES: FeatureSpec = {
  timestamp: { dtype: 'float32', shape: [1], names: null },
  frame_index: { dtype: 'int64', shape: [1], names: null },
  episode_index: { dtype: 'int64', shape: [1], names: null },
  index: { dtype: 'int64', shape: [1], names: null },
  task_index: { dtype: 'int64', shape: [1], names: null },
};

/**
 * Đặc trưng số float32 (`action`, `observation.state`); writer lõi chỉ nhận loại này.
 * `length` 1 thành cột vô hướng trong parquet (như `shape == (1,)` của LeRobot).
 */
export interface VectorFeature {
  readonly key: string;
  readonly length: number;
}

/** Đặc trưng đã kiểm, chia theo loại. */
export interface CheckedFeatures {
  readonly vectors: readonly VectorFeature[];
  readonly videos: readonly VideoFeature[];
}

const VIDEO_NAMES = ['height', 'width', 'channels'];

function checkVideo(key: string, f: FeatureDef): VideoFeature {
  const bad = (why: string): never => {
    throw new DatasetError('dataset.meta_invalid', `'${key}': ${why}`);
  };
  const camera = key.slice(IMAGES_PREFIX.length);
  if (!key.startsWith(IMAGES_PREFIX) || !/^[\w-]+$/.test(camera)) {
    bad(`đặc trưng video phải tên ${IMAGES_PREFIX}<camera>`);
  }
  const [height = 0, width = 0, channels = 0] = f.shape;
  if (f.shape.length !== 3 || channels !== 3) bad('shape video phải là [height, width, 3]');
  for (const n of [height, width]) {
    // yuv420p cần cạnh chẵn.
    if (!Number.isSafeInteger(n) || n < 2 || n % 2 !== 0) bad('cạnh ảnh phải là số nguyên chẵn');
  }
  if (f.names === null || f.names.join() !== VIDEO_NAMES.join()) {
    bad("names video phải là ['height', 'width', 'channels']");
  }
  return { key, camera, width, height };
}

/**
 * Kiểm bộ đặc trưng người dùng: vector float32 1 chiều và video (`dtype: 'video'`, tên
 * `observation.images.<camera>`, shape `[h, w, 3]`); tên không trùng cột mặc định, không chứa `/`.
 */
export function checkFeatures(spec: FeatureSpec): CheckedFeatures {
  const keys = Object.keys(spec);
  if (keys.length === 0) throw new DatasetError('dataset.meta_invalid', 'features rỗng');
  const out: VectorFeature[] = [];
  const videos: VideoFeature[] = [];
  for (const key of keys) {
    const f = spec[key] as FeatureDef;
    if (key in DEFAULT_FEATURES || key === '' || key.includes('/')) {
      throw new DatasetError('dataset.meta_invalid', `tên đặc trưng không hợp lệ: '${key}'`);
    }
    if (f.dtype === 'video') {
      videos.push(checkVideo(key, f));
      continue;
    }
    if (f.dtype !== 'float32' || f.shape.length !== 1) {
      throw new DatasetError(
        'dataset.meta_invalid',
        `'${key}': writer chỉ nhận vector float32 1 chiều và video`,
      );
    }
    const n = f.shape[0] ?? 0;
    if (!Number.isSafeInteger(n) || n < 1) {
      throw new DatasetError('dataset.meta_invalid', `'${key}': shape không hợp lệ`);
    }
    if (f.names !== null && (f.names.length !== n || new Set(f.names).size !== n)) {
      throw new DatasetError(
        'dataset.meta_invalid',
        `'${key}': names phải có đúng ${n} tên khác nhau`,
      );
    }
    out.push({ key, length: n });
  }
  if (out.length === 0) throw new DatasetError('dataset.meta_invalid', 'cần ít nhất một vector');
  return { vectors: out, videos };
}

/**
 * `features` trong `info.json`: đặc trưng người dùng rồi 5 cột mặc định (dạng `shape` là mảng).
 * `videoInfo`: khối `info` của từng đặc trưng video (LeRobot thêm sau khi episode đầu mã hoá xong).
 */
export function infoFeatures(
  spec: FeatureSpec,
  videoInfo: Readonly<Record<string, Record<string, unknown>>> = {},
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, f] of Object.entries({ ...spec, ...DEFAULT_FEATURES })) {
    const info = videoInfo[key];
    out[key] = {
      dtype: f.dtype,
      shape: [...f.shape],
      names: f.names === null ? null : [...f.names],
      ...(info === undefined ? {} : { info }),
    };
  }
  return out;
}

/** `datasets.Features.to_dict()` như trong metadata `huggingface` của file data (không có video). */
export function hfFeatures(spec: FeatureSpec): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, f] of Object.entries({ ...spec, ...DEFAULT_FEATURES })) {
    if (f.dtype === 'video' || f.dtype === 'image') continue;
    const value = { dtype: f.dtype, _type: 'Value' };
    // `shape == (1,)` thành cột vô hướng, vector thành `List` có độ dài cố định.
    out[key] =
      f.shape.length === 1 && f.shape[0] === 1
        ? value
        : { feature: value, length: f.shape[0], _type: 'List' };
  }
  return out;
}
