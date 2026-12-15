// SPDX-License-Identifier: Apache-2.0
// Đọc lại dataset v3.0 của Faibot M1 (do writer này hay LeRobot Python ghi): kiểm `info.json` theo quy ước M1
// (`v0_6_1/m1.ts`), rồi lấy `action`, `observation.state` 13 chiều của từng episode (`readVectorDataset`).
import type { DatasetStore } from '@faibotic/contracts';
import { M1_DATASET_NAMES, checkM1Info, type M1DatasetLayout } from '../v0_6_1/m1.ts';
import type { ParquetDecode } from './parquet.ts';
import { readVectorDataset, type VectorDataset, type VectorEpisode } from './vector-dataset.ts';

/** Một episode M1 đã đọc (`length × 13`). */
export type M1Episode = VectorEpisode;

/** Dataset M1 đã đọc. */
export type M1Dataset = VectorDataset<M1DatasetLayout>;

/** Đọc dataset M1 trong `store`; không phải dataset M1 hợp lệ thì ném (`M1DatasetError` hay `DatasetError`). */
export function readM1Dataset(store: DatasetStore, decode: ParquetDecode): Promise<M1Dataset> {
  return readVectorDataset(store, decode, checkM1Info, M1_DATASET_NAMES.length);
}
