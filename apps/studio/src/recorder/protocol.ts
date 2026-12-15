// SPDX-License-Identifier: Apache-2.0
// Thông điệp khởi động main → recorder.worker: hai đầu `MessageChannel` (cổng ghi C5 và cổng camera).

export interface RecorderInit {
  readonly type: 'init';
  /** Đầu recorder của cổng ghi; đầu kia ở control.worker. */
  readonly link: MessagePort;
  /** Đầu recorder của cổng camera; đầu kia ở camera.worker. */
  readonly camera: MessagePort;
}

/** Thông điệp main → control.worker trao đầu runtime của cổng ghi. */
export interface RecordLinkInit {
  readonly type: 'record-link';
  readonly port: MessagePort;
}
