// SPDX-License-Identifier: Apache-2.0
// Hạn chờ RPC main → control.worker theo từng phương thức. Mọi lời gọi giữ hạn mặc định 5 s (lệnh điều khiển,
// teleop, dừng khẩn, motion: hỏng thì phải báo ngay), trừ `loadPolicy`: nạp model ACT cỡ trăm MB vào ORT
// (tạo session, warmup, tự kiểm p95) trên máy không có GPU mất hàng chục giây. Hạn vẫn hữu hạn.
// Chỉ nhập kiểu: control.worker và bản giả cũng đọc hằng ở đây.
import type { RpcClientOptions } from './rpc-client.ts';
import type { ControlMethods } from './session.ts';

/**
 * Hạn nạp policy trong control.worker (lệnh `open` tới policy.worker, gồm session, warmup, tự kiểm). Quá hạn thì
 * huỷ lần nạp (gửi `cancel`) và báo `policy.timeout`. 120 s: model ACT SO-101 137 MB trên Chromium không GPU
 * vượt 5 s; để dư nhiều lần cho laptop yếu và model lớn hơn (tới vài trăm MB).
 */
export const POLICY_OPEN_TIMEOUT_MS = 120_000;

/**
 * Hạn RPC `loadPolicy` phía main: dài hơn hạn nạp bên trong 10 s để lỗi `policy.timeout` (có huỷ lần nạp) về tới
 * trước; hạn này chỉ là lưới an toàn khi chính control.worker treo (`runtime.rpc_timeout`).
 */
export const LOAD_POLICY_RPC_TIMEOUT_MS = POLICY_OPEN_TIMEOUT_MS + 10_000;

/** Tuỳ chọn client RPC của control.worker: hạn mặc định cho mọi phương thức, riêng `loadPolicy` dài hơn. */
export const CONTROL_RPC_OPTIONS: RpcClientOptions<ControlMethods> = {
  methodTimeoutMs: { loadPolicy: LOAD_POLICY_RPC_TIMEOUT_MS },
};
