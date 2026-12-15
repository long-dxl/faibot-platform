// SPDX-License-Identifier: Apache-2.0
// `json.dumps` mặc định của Python (dấu phân cách ", " và ": ", không xuống dòng), cho chuỗi metadata
// nhúng trong parquet. Chỉ nhận dữ liệu JSON thuần: chuỗi, số nguyên, boolean, null, mảng, đối tượng.

/** Chuỗi như `json.dumps(value)` của Python với `ensure_ascii=True` mặc định. */
export function pyJsonDumps(value: unknown): string {
  if (value === null) return 'null';
  if (typeof value === 'string') {
    return JSON.stringify(value).replace(
      /[\u0080-\uffff]/g,
      (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`,
    );
  }
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) throw new RangeError('pyJsonDumps: chỉ nhận số nguyên');
    return String(value);
  }
  if (Array.isArray(value)) return `[${value.map(pyJsonDumps).join(', ')}]`;
  if (typeof value === 'object') {
    const parts = Object.entries(value as Record<string, unknown>).map(
      ([k, v]) => `${pyJsonDumps(k)}: ${pyJsonDumps(v)}`,
    );
    return `{${parts.join(', ')}}`;
  }
  throw new TypeError(`pyJsonDumps: kiểu ${typeof value} không hỗ trợ`);
}
