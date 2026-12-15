// SPDX-License-Identifier: Apache-2.0
// Mục 4: parquet-wasm ghi rồi đọc lại bảng 1.000 dòng trong worker. Bảng tạo bằng flechette
// (Arrow IPC), cột giống dữ liệu LeRobot v3: index, episode_index, timestamp, observation.state[6].
import {
  fixedSizeList,
  float32,
  int64,
  tableFromArrays,
  tableFromIPC,
  tableToIPC,
  field,
} from '@uwdata/flechette';
import initParquet, {
  Compression,
  Table,
  WriterPropertiesBuilder,
  readParquet,
  writeParquet,
} from 'parquet-wasm';
import wasmUrl from 'parquet-wasm/esm/parquet_wasm_bg.wasm?url';
import { runInWorker } from './worker-kit.ts';

const ROWS = 1000;
const DOF = 6;

runInWorker(4, 'parquet-wasm ghi/đọc 1.000 dòng', async () => {
  const t0 = performance.now();
  await initParquet({ module_or_path: wasmUrl });
  const tInit = performance.now() - t0;

  const index = BigInt64Array.from({ length: ROWS }, (_, i) => BigInt(i));
  const episode = BigInt64Array.from({ length: ROWS }, (_, i) => BigInt(Math.floor(i / 250)));
  const timestamp = Float32Array.from({ length: ROWS }, (_, i) => (i % 250) / 30);
  const state = Array.from({ length: ROWS }, (_, i) =>
    Array.from({ length: DOF }, (_, j) => Math.fround(Math.sin(i * 0.01 + j) * 90)),
  );
  const arrow = tableFromArrays(
    { index, episode_index: episode, timestamp, 'observation.state': state },
    {
      types: {
        index: int64(),
        episode_index: int64(),
        timestamp: float32(),
        'observation.state': fixedSizeList(field('item', float32()), DOF),
      },
    },
  );
  const ipc = tableToIPC(arrow, { format: 'stream' });
  if (ipc === null) return { ok: false, detail: 'tableToIPC trả null' };

  const t1 = performance.now();
  const props = new WriterPropertiesBuilder().setCompression(Compression.SNAPPY).build();
  const parquet = writeParquet(Table.fromIPCStream(ipc), props);
  const tWrite = performance.now() - t1;
  const t2 = performance.now();
  const back = tableFromIPC(readParquet(parquet).intoIPCStream(), { useBigInt: true });
  const tRead = performance.now() - t2;

  const errors: string[] = [];
  if (back.numRows !== ROWS) errors.push(`numRows ${back.numRows}`);
  const bIndex = back.getChild('index')?.toArray();
  const bEp = back.getChild('episode_index')?.toArray();
  const bTs = back.getChild('timestamp')?.toArray();
  const bState = back.getChild('observation.state');
  for (let i = 0; i < ROWS && errors.length < 5; i += 1) {
    if (bIndex?.[i] !== index[i]) errors.push(`index[${i}]`);
    if (bEp?.[i] !== episode[i]) errors.push(`episode_index[${i}]`);
    if (bTs?.[i] !== timestamp[i]) errors.push(`timestamp[${i}]`);
    const row = bState?.at(i) as ArrayLike<number> | null | undefined;
    for (let j = 0; j < DOF; j += 1) {
      if (row?.[j] !== state[i]?.[j]) {
        errors.push(`observation.state[${i}][${j}]`);
        break;
      }
    }
  }
  return {
    ok: errors.length === 0,
    detail:
      `${back.numRows} dòng, parquet ${parquet.byteLength} B (snappy); init ${tInit.toFixed(0)} ms, ` +
      `ghi ${tWrite.toFixed(1)} ms, đọc ${tRead.toFixed(1)} ms` +
      (errors.length > 0 ? `; SAI: ${errors.join(', ')}` : '; dữ liệu đọc lại khớp từng giá trị'),
    file: { name: 'spike.parquet', bytes: parquet.slice().buffer },
  };
});
