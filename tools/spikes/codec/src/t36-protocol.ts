// SPDX-License-Identifier: Apache-2.0
// Thông điệp trang ↔ worker của T3.6 (giết trình duyệt giữa episode, khôi phục) và T3.9 (ghi 30 phút).

export interface T36Request {
  /**
   * `write`: ghi 5 episode vào OPFS rồi ghi episode 6 mãi (hoặc chốt nó, `kill = saving`) cho tới khi bị giết;
   * `recover`: mở lại bằng `resume`, ghi tiếp tới đủ 7 episode, xuất dataset;
   * `memory`: T3.9, ghi `episodes` episode × `frames` khung vào OPFS, báo bộ nhớ theo nhịp.
   */
  readonly phase: 'write' | 'recover' | 'memory';
  readonly kill: 'recording' | 'saving';
  readonly codec: 'h264' | 'av1';
  readonly episodes: number;
  readonly frames: number;
}

export type T36Reply =
  | {
      readonly type: 'progress';
      readonly stage: string;
      readonly episodes: number;
      readonly frames: number;
    }
  | {
      readonly type: 'sample';
      readonly tS: number;
      readonly episodes: number;
      readonly openFrames: number;
      readonly bufferedBytes: number;
      readonly encodeQueue: number;
      readonly usageBytes: number;
    }
  | {
      readonly type: 'done';
      readonly result: Record<string, unknown>;
      readonly files: readonly (readonly [string, Uint8Array])[];
    }
  | { readonly type: 'error'; readonly error: string };
