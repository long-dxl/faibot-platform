// SPDX-License-Identifier: Apache-2.0
// Thông điệp giữa trang thử và các worker của bài thử COOP/COEP.

/** Kết quả một mục thử (số thứ tự theo bảng trong KET-QUA.md). */
export interface SpikeResult {
  readonly step: number;
  readonly name: string;
  readonly ok: boolean;
  readonly detail: string;
  readonly ms: number;
  readonly cspViolations: readonly string[];
}

/** Worker gửi về: kết quả, và tuỳ chọn một file để lưu (mp4, parquet) cho bước kiểm bằng Python. */
export interface WorkerReply {
  readonly result: SpikeResult;
  readonly file?: { readonly name: string; readonly bytes: ArrayBuffer };
}

/** Đầu vào cố định cho model tí hon. */
export const MODEL_INPUT: readonly number[] = [1, 2, 3, 4];
