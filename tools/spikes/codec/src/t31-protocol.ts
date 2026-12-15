// SPDX-License-Identifier: Apache-2.0
// Thông điệp trang ↔ worker của T3.1.

export interface T31Request {
  readonly episodes: number;
  readonly frames: number;
  readonly codec: 'h264' | 'av1';
  readonly bitrateMode: 'variable' | 'quantizer';
  readonly quantizer?: number;
  readonly save: boolean;
}

export interface T31Reply {
  readonly request: T31Request;
  readonly userAgent: string;
  /** Giá trị action/state từng khung theo thứ tự ghi, và [số khung, task] từng episode. */
  readonly source: {
    readonly meta: unknown;
    readonly episodes: readonly (readonly [number, string])[];
    readonly frames: readonly (readonly [number[], number[]])[];
  };
  readonly summary: Record<string, number | string | null>;
  readonly files: readonly (readonly [string, Uint8Array])[];
}

/** Worker lỗi: trang ghi `result.json` chỉ có `error`. */
export interface T31Failure {
  readonly error: string;
}
