// SPDX-License-Identifier: Apache-2.0
// Đọc lại dataset v3.0 của Faibot M1 bản gọn (`faibot_m1_lite` 16 chiều, hay trạm bàn `faibot_m1_lite_tram_ban` 12
// chiều; 3 camera), do writer này hay LeRobot Python ghi: kiểm `info.json` theo `v0_6_1/m1-lite.ts` (chế độ suy ra từ
// `robot_type`), rồi lấy `action`, `observation.state` của từng episode.
import type { DatasetStore } from '@faibotic/contracts';
import {
  checkM1LiteInfo,
  type M1LiteDatasetLayout,
  type M1LiteRobotMode,
} from '../v0_6_1/m1-lite.ts';
import type { ParquetDecode } from './parquet.ts';
import { readVectorDataset, type VectorDataset } from './vector-dataset.ts';

/** Dataset M1 bản gọn đã đọc; mỗi episode `length × names.length` (16 hay 12), cột theo `names` của bố cục. */
export type M1LiteDataset = VectorDataset<M1LiteDatasetLayout>;

/**
 * Đọc dataset M1 bản gọn trong `store`; sai quy ước thì `M1LiteDatasetError`, dataset hỏng thì
 * `DatasetError('dataset.io')`. `mode` có thì `robot_type` phải đúng chế độ đó; vắng thì nhận cả hai chế độ.
 */
export function readM1LiteDataset(
  store: DatasetStore,
  decode: ParquetDecode,
  mode?: M1LiteRobotMode,
): Promise<M1LiteDataset> {
  return readVectorDataset(
    store,
    decode,
    (info) => checkM1LiteInfo(info, mode),
    (l) => l.names.length,
  );
}
