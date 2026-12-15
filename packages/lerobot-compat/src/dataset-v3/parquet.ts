// SPDX-License-Identifier: Apache-2.0
// Bảng Arrow (flechette) → parquet (parquet-wasm), nén snappy như pyarrow mà LeRobot dùng.
// parquet-wasm phải được khởi tạo trước: Node nạp sẵn wasm; trình duyệt gọi `init(url)` trong worker.
import {
  field,
  fixedSizeList,
  float32,
  float64,
  int64,
  list,
  tableFromArrays,
  tableFromIPC,
  tableToIPC,
  utf8,
} from '@uwdata/flechette';
import type { DataType, Table } from '@uwdata/flechette';
import { DatasetError } from './errors.ts';

/** Builder của parquet-wasm: mỗi lệnh `set*` tiêu thụ builder cũ và trả builder mới (wasm-bindgen). */
interface PropsBuilder {
  setCompression(c: number): PropsBuilder;
  setCreatedBy(v: string): PropsBuilder;
  build(): unknown;
}

/** Phần của module `parquet-wasm` mà writer dùng (truyền module đã khởi tạo vào). */
export interface ParquetWasm {
  readonly Table: { fromIPCStream(ipc: Uint8Array): unknown };
  readonly WriterPropertiesBuilder: new () => PropsBuilder;
  readonly Compression: { readonly SNAPPY: number };
  writeParquet(table: never, props?: never): Uint8Array;
  /** Cần cho `parquetDecoder` (ghi tiếp, xem lại episode). */
  readParquet?(data: Uint8Array): { intoIPCStream(): Uint8Array };
}

/** Mã hoá một bảng Arrow thành file parquet. */
export type ParquetEncode = (table: Table) => Uint8Array;

/** `created_by` ghi vào file parquet. */
export const PARQUET_CREATED_BY = 'faibotic lerobot-compat (parquet-wasm 0.9.0)';

/** Dựng hàm mã hoá từ module parquet-wasm đã khởi tạo. */
export function parquetEncoder(wasm: ParquetWasm): ParquetEncode {
  return (table) => {
    const ipc = tableToIPC(table, { format: 'stream' });
    if (ipc === null) throw new Error('tableToIPC trả null');
    const props = new wasm.WriterPropertiesBuilder()
      .setCompression(wasm.Compression.SNAPPY)
      .setCreatedBy(PARQUET_CREATED_BY)
      .build();
    const t = wasm.Table.fromIPCStream(ipc);
    return wasm.writeParquet(t as never, props as never);
  };
}

/** Giải mã một file parquet thành bảng Arrow (số nguyên 64 bit thành `bigint`). */
export type ParquetDecode = (data: Uint8Array) => Table;

/** Dựng hàm giải mã từ module parquet-wasm đã khởi tạo. */
export function parquetDecoder(wasm: ParquetWasm): ParquetDecode {
  if (wasm.readParquet === undefined) throw new Error('module parquet-wasm thiếu readParquet');
  return (data) => {
    const t = wasm.readParquet?.(data);
    if (t === undefined) throw new Error('module parquet-wasm thiếu readParquet');
    return tableFromIPC(t.intoIPCStream(), { useBigInt: true });
  };
}

/**
 * Giải mã file parquet `path` của kho; file hỏng (cắt cụt, sai cấu trúc) thì `DatasetError('dataset.io')`
 * (`detail.reason = 'corrupt'`, `detail.path`), thông điệp mở đầu bằng đường dẫn.
 */
export function decodeFile(decode: ParquetDecode, raw: Uint8Array, path: string): Table {
  try {
    return decode(raw);
  } catch (e) {
    throw new DatasetError(
      'dataset.io',
      `${path}: parquet hỏng (${e instanceof Error ? e.message : String(e)})`,
      { reason: 'corrupt', path },
    );
  }
}

/** Một cột: tên, giá trị, kiểu Arrow. */
export interface ColumnInput {
  readonly name: string;
  readonly values: unknown[] | BigInt64Array | Float32Array | Float64Array;
  readonly type: DataType;
}

/** Bảng Arrow có metadata cấp schema (ví dụ `huggingface`, `pandas`). */
export function makeTable(
  columns: readonly ColumnInput[],
  metadata?: Record<string, string>,
): Table {
  const data: Record<string, ColumnInput['values']> = {};
  const types: Record<string, DataType> = {};
  for (const c of columns) {
    data[c.name] = c.values;
    types[c.name] = c.type;
  }
  const table = tableFromArrays(data as Parameters<typeof tableFromArrays>[0], { types });
  if (metadata !== undefined) table.schema.metadata = new Map(Object.entries(metadata));
  return table;
}

/** Kiểu Arrow giống schema pyarrow của LeRobot. */
export const arrow = {
  int64: (): DataType => int64(),
  float32: (): DataType => float32(),
  float64: (): DataType => float64(),
  utf8: (): DataType => utf8(),
  /** `fixed_size_list<element: float>[n]` (HF `List(length=n)`). */
  floatVector: (n: number): DataType => fixedSizeList(field('element', float32()), n),
  /** `list<element: string>`. */
  stringList: (): DataType => list(field('element', utf8())),
  /** `list<element: int64>` (cột `stats/…/count`). */
  int64List: (): DataType => list(field('element', int64())),
  /** `list<element: double>` lồng `depth` tầng (cột `stats/…` theo shape). */
  doubleList: (depth: number): DataType => {
    let t: DataType = float64();
    for (let i = 0; i < depth; i++) t = list(field('element', t));
    return t;
  },
};
