// SPDX-License-Identifier: Apache-2.0
// Thống kê nhỏ cho vòng lặp: phân vị, cửa sổ đo.

/** Phân vị `q` (0–1) theo cách "nearest rank"; mảng rỗng trả 0. */
export function percentile(values: readonly number[], q: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.min(sorted.length, Math.max(1, Math.ceil(q * sorted.length)));
  return sorted[rank - 1] ?? 0;
}

/** Trung bình; mảng rỗng trả 0. */
export function mean(values: readonly number[]): number {
  if (values.length === 0) return 0;
  let s = 0;
  for (const v of values) s += v;
  return s / values.length;
}
