// SPDX-License-Identifier: Apache-2.0
// `meta/tasks.parquet` như LeRobot 0.6.1 ghi (`DataFrame.to_parquet`, index là cột `task`).
import { arrow, makeTable } from './parquet.ts';
import { pyJsonDumps } from './pyjson.ts';
import type { Table } from '@uwdata/flechette';

/** Metadata `pandas` của `tasks.parquet` như `DataFrame.to_parquet` (index là cột `task`). */
export function tasksPandasMetadata(): string {
  return pyJsonDumps({
    index_columns: ['task'],
    column_indexes: [
      {
        name: null,
        field_name: null,
        pandas_type: 'unicode',
        numpy_type: 'object',
        metadata: { encoding: 'UTF-8' },
      },
    ],
    columns: [
      {
        name: 'task_index',
        field_name: 'task_index',
        pandas_type: 'int64',
        numpy_type: 'int64',
        metadata: null,
      },
      {
        name: 'task',
        field_name: 'task',
        pandas_type: 'unicode',
        numpy_type: 'object',
        metadata: null,
      },
    ],
    attributes: {},
    creator: { library: 'faibotic-lerobot-compat', version: '0.6.1' },
    pandas_version: '2.3.3',
  });
}

/** Bảng `tasks.parquet`: `task_index` 0..n-1 theo thứ tự `all`. */
export function tasksTable(all: readonly string[]): Table {
  return makeTable(
    [
      {
        name: 'task_index',
        values: BigInt64Array.from(all, (_, i) => BigInt(i)),
        type: arrow.int64(),
      },
      { name: 'task', values: [...all], type: arrow.utf8() },
    ],
    { pandas: tasksPandasMetadata() },
  );
}
