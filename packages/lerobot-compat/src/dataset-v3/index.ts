// SPDX-License-Identifier: Apache-2.0
// Writer dataset LeRobot v3.0 (adapter 0.6.1).
export {
  createV3Writer,
  tasksPandasMetadata,
  type V3Writer,
  type V3WriterOptions,
} from './writer.ts';
export { DatasetError } from './errors.ts';
export {
  DEFAULT_FEATURES,
  checkFeatures,
  hfFeatures,
  infoFeatures,
  type CheckedFeatures,
  type VectorFeature,
} from './features.ts';
export * from './layout.ts';
export {
  decodeFile,
  parquetDecoder,
  parquetEncoder,
  PARQUET_CREATED_BY,
  type ParquetDecode,
  type ParquetEncode,
  type ParquetWasm,
} from './parquet.ts';
export { pyJsonDumps } from './pyjson.ts';
export { MemoryStore } from './memory-store.ts';
export {
  IMAGES_PREFIX,
  VIDEO_GOP,
  VIDEO_PIX_FMT,
  videoInfo,
  videoPixFmt,
  type VideoBackend,
  type VideoFeature,
  type VideoTrackConfig,
  type VideoTrackEncoder,
} from './video.ts';
export { codecString, webCodecsVideo, type WebCodecsVideoOptions } from './webcodecs.ts';
// `stats.json` như `compute_stats.py` 0.6.1 (WP-304a) và kho OPFS (WP-305a).
export * from './stats.ts';
export * from './opfs-store.ts';
// Ghi bền, khôi phục sau crash, ghi tiếp, liệt kê và dọn (WP-305b, C9 v0.2).
export * from './recovery.ts';
export * from './storage.ts';
// Kiểm toàn vẹn dataset trước khi ghi tiếp, khôi phục, đọc lại, tải lên.
export * from './verify.ts';
export { inspectMp4, Mp4StructureError, type Mp4VideoTrack } from './mp4.ts';
// Stats trong writer: khung ảnh lấy mẫu, cột `stats/…` của meta/episodes (WP-304b).
export * from './frame-spool.ts';
export * from './episode-stats.ts';
export { readFramePixels, readPixelsOf } from './pixels.ts';
// Dataset Faibot M1 (TM.13): đọc lại, kiểm quy ước 13 khớp; dựng meta ở `v0_6_1` (`m1DatasetMeta`).
export { readM1Dataset, type M1Dataset, type M1Episode } from './m1.ts';
// Dataset Faibot M1 bản gọn (ML.11): đọc lại 16 chiều; dựng meta ở `v0_6_1` (`m1LiteDatasetMeta`).
export { readM1LiteDataset, type M1LiteDataset } from './m1-lite.ts';
export {
  readVectorDataset,
  type VectorDataset,
  type VectorEpisode,
  type VectorLayout,
} from './vector-dataset.ts';
