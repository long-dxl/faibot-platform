// SPDX-License-Identifier: Apache-2.0
// Thông điệp trang ↔ worker của bài thử ghi nguyên tử trên OPFS.

export type WriteMethod = 'inplace' | 'writable' | 'swap';

export interface OpfsRequest {
  readonly method: WriteMethod;
  readonly phase: 'write' | 'check' | 'bench';
  readonly bytes: number;
}

export type OpfsReply =
  | { readonly type: 'progress'; readonly writes: number; readonly version: number }
  | {
      readonly type: 'check';
      /** Cỡ file đọc lại và các giá trị byte khác nhau trong file. */
      readonly size: number;
      readonly values: readonly number[];
      /** File nguyên vẹn: đúng cỡ và chỉ một giá trị byte (một phiên bản trọn vẹn). */
      readonly intact: boolean;
      /** Tên mọi mục trong thư mục thử (file tạm còn sót). */
      readonly entries: readonly string[];
    }
  | {
      readonly type: 'bench';
      readonly writes: number;
      readonly mbPerS: number;
      readonly msP50: number;
      readonly msMax: number;
    }
  | { readonly type: 'error'; readonly error: string };
