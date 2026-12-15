// SPDX-License-Identifier: Apache-2.0
// recorder.worker (WP-308a): vỏ mỏng quanh `createRecorder` của lerobot-compat. Main trao hai cổng lúc khởi động
// (cổng ghi C5 tới control.worker, cổng camera tới camera.worker) rồi đứng ngoài. Dataset ghi vào OPFS
// (`datasets/<namespace>/<tên>`), video mã hoá bằng WebCodecs. Thông điệp đến trước khi parquet-wasm sẵn sàng
// nằm chờ trong cổng (MessagePort chỉ bắt đầu giao khi gán `onmessage`). Khởi động lỗi: xem `boot.ts`.
import { createRecorder, type RecorderCameraPort } from '@faibotic/lerobot-compat/recorder';
import {
  OpfsDatasetStore,
  parquetDecoder,
  parquetEncoder,
  webCodecsVideo,
} from '@faibotic/lerobot-compat/dataset-v3';
import initParquet, * as parquet from 'parquet-wasm';
import wasmUrl from 'parquet-wasm/esm/parquet_wasm_bg.wasm?url';
import { bootRecorder, type BootLinkPort, type RecorderFailed } from './boot.ts';
import type { RecorderInit } from './protocol.ts';

const scope = self as unknown as {
  onmessage: ((e: MessageEvent<RecorderInit>) => void) | null;
  postMessage(m: RecorderFailed): void;
};

scope.onmessage = (e) => {
  if (e.data.type !== 'init') return;
  scope.onmessage = null;
  void bootRecorder<RecorderCameraPort>(
    e.data.link as unknown as BootLinkPort,
    e.data.camera as unknown as RecorderCameraPort,
    {
      init: async () => {
        await initParquet({ module_or_path: wasmUrl });
      },
      start: (link, camera) => {
        createRecorder({
          link,
          camera,
          store: async (meta) => {
            const s = await OpfsDatasetStore.open(meta.repoId);
            await s.persist().catch(() => false);
            return s;
          },
          encodeParquet: parquetEncoder(parquet),
          // Ghi tiếp (`resume`) đọc lại `tasks.parquet` của dataset đã có.
          decodeParquet: parquetDecoder(parquet),
          video: webCodecsVideo(),
        });
      },
      report: (m) => scope.postMessage(m),
    },
  );
};
