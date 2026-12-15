// SPDX-License-Identifier: Apache-2.0
// Cổng ghi giữa control.worker và recorder.worker (C5 record, PLAN 3.7 điểm 1). Main chỉ tạo
// `MessageChannel` lúc khởi động rồi trao hai đầu cho hai worker; mọi thông điệp dưới đây đi thẳng giữa hai
// worker, không qua main. Runtime là chủ phiên: recorder chỉ làm theo lệnh và báo lại.
import type { DatasetHandle, DatasetMeta, EpisodeResult, StorageStatus } from '../data/dataset.ts';
import type { ContractError } from '../infra/errors.ts';

/** Phiên bản giao thức cổng ghi; tăng khi đổi phá vỡ thông điệp. Recorder từ chối `open` khác phiên bản. */
export const RECORD_LINK_VERSION = 1;

/** Bit của `held` trong thông điệp `sample`. */
export const RECORD_HELD = {
  /** `state` dùng lại số đọc follower trước (lần đọc của tick này mất gói). */
  STATE: 1,
  /** `action` là goal cuối đã gửi (tick này không có lệnh mới: mất gói đọc leader hoặc lệnh ghi lỗi). */
  ACTION: 2,
} as const;

/**
 * Trạng thái recorder gửi về runtime (≥ 2 Hz khi đang mở dataset; cũng là nhịp sống). Runtime gộp vào
 * `RecordStatus` của C5; số khung, `heldFrames` do runtime đếm.
 */
export interface RecorderStatus {
  /** Đồng hồ chung (`performance.timeOrigin + performance.now()`, ms) lúc recorder gửi. */
  readonly t: number;
  /** Episode đã chốt trong dataset. */
  readonly episodes: number;
  /** Tổng khung của các episode đã chốt. */
  readonly totalFrames: number;
  /** Tick của episode đang mở phải dùng lại khung camera trước. */
  readonly reusedImages: number;
  /** Hàng đợi mã hoá lớn nhất trong các camera (số khung). */
  readonly encodeQueue: number;
  /** p95 của `t` tick − `tCaptureMs` của khung ghép vào (ms); không có camera thì `null`. */
  readonly imageLagP95Ms: number | null;
  readonly storage: StorageStatus | null;
}

/** Thông điệp runtime → recorder. Lệnh có `seq` chờ đúng một `ack` cùng `seq`; `tick`, `sample` không chờ. */
export type RecordLinkToRecorder =
  | {
      readonly type: 'open';
      readonly seq: number;
      readonly version: number;
      readonly meta: DatasetMeta;
      /** Tên camera (khoá `observation.images.<name>`), theo thứ tự trong `meta.features`. */
      readonly cameras: readonly string[];
      /** `RecordDatasetRequest.resume` của C5 (vắng là `false`); recorder chuyển cho writer (C9). */
      readonly resume: boolean;
    }
  | { readonly type: 'episode.begin'; readonly seq: number; readonly task: string }
  /** Đầu tick, trước mọi IO bus của tick; recorder chuyển ngay thành `take` sang camera.worker. */
  | { readonly type: 'tick'; readonly tick: number; readonly t: number }
  /**
   * Cuối tick. Mỗi tick lúc `record` có đúng một `sample` (cùng `tick` với mốc đầu tick). `state`, `action`
   * theo đúng thứ tự `names` của `observation.state` và `action` trong `meta`, đơn vị LeRobot; gửi bằng
   * transfer. `held`: tổ hợp bit `RECORD_HELD`. Dừng hoặc bỏ episode giữa tick thì `episode.end`/`episode.discard`
   * có thể đến sau một `tick` chưa có `sample`: recorder bỏ mốc đó, không tính là thiếu ghép.
   */
  | {
      readonly type: 'sample';
      readonly tick: number;
      readonly t: number;
      readonly state: Float32Array;
      readonly action: Float32Array;
      readonly held: number;
    }
  | { readonly type: 'episode.end'; readonly seq: number }
  /** Bỏ episode đang mở: recorder xoá phần đã mã hoá, đóng mọi khung đang giữ; episode đã chốt không đổi. */
  | { readonly type: 'episode.discard'; readonly seq: number; readonly reason?: ContractError }
  | { readonly type: 'finalize'; readonly seq: number };

/** Thông điệp recorder → runtime. */
export type RecordLinkFromRecorder =
  | {
      readonly type: 'ack';
      readonly seq: number;
      readonly ok: true;
      /** `episode.begin`: chỉ số episode vừa mở (`frames` = 0); `episode.end`: episode vừa chốt. */
      readonly episode?: EpisodeResult;
      /** `finalize`; `open` khi dataset đã có sẵn episode. */
      readonly dataset?: DatasetHandle;
    }
  | {
      readonly type: 'ack';
      readonly seq: number;
      readonly ok: false;
      readonly error: ContractError;
    }
  | { readonly type: 'status'; readonly status: RecorderStatus }
  /** Recorder tự bỏ episode đang mở (`dataset.realtime`, `dataset.encode_failed`, `dataset.quota`…). */
  | { readonly type: 'abort'; readonly error: ContractError };

/**
 * Một đầu cổng ghi, phần tối thiểu của `MessagePort` mà hai bên dùng (test thay bằng cặp cổng trong bộ nhớ).
 * Đầu runtime: `RecordLinkPort<RecordLinkToRecorder, RecordLinkFromRecorder>`; đầu recorder thì ngược lại.
 */
export interface RecordLinkPort<Out, In> {
  postMessage(message: Out, transfer?: Transferable[]): void;
  onmessage: ((ev: { readonly data: In }) => void) | null;
}
