// SPDX-License-Identifier: Apache-2.0
// C7. Kiểu mã lỗi dùng chung. Mã cụ thể của từng miền nằm trong file của lane chủ
// (ví dụ `driver/errors.ts` cho `bus.*`); thông điệp tiếng Việt nằm ở Studio.

/** Danh sách miền lỗi; phần trước dấu chấm của mọi mã lỗi. */
export const ERROR_DOMAINS = [
  'bus',
  'hal',
  'runtime',
  'camera',
  'dataset',
  'hub',
  'train',
  'policy',
] as const;

/** Một miền lỗi, ví dụ `bus`. */
export type Domain = (typeof ERROR_DOMAINS)[number];

/** Mã lỗi dạng `<miền>.<tên>`, ví dụ `bus.timeout`. */
export type ErrorCode = `${Domain}.${string}`;

/** Các mã lỗi thuộc một miền cho trước. */
export type ErrorCodeOf<D extends Domain> = `${D}.${string}`;

/** Lỗi có cấu trúc đi qua ranh giới gói hoặc ranh giới worker; `message` dành cho log, không hiện cho người dùng. */
export interface ContractError {
  readonly code: ErrorCode;
  readonly message: string;
  readonly retryable?: boolean;
  readonly detail?: Readonly<Record<string, string | number | boolean>>;
}
