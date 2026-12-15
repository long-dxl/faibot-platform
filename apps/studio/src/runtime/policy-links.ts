// SPDX-License-Identifier: Apache-2.0
// Cổng policy và cổng camera của control.worker (PLAN 3.12 mục 1, WP-505). Main tạo `MessageChannel`, trao một
// đầu cho control.worker và đầu kia cho policy.worker (hoặc camera.worker), rồi đứng ngoài: không chuyển quan
// sát, ảnh hay action nào. Một cổng policy chỉ nạp một model (sau `unloadPolicy` cổng chết theo), nên đổi model
// thì tạo policy.worker và cổng mới, kết thúc worker cũ. Cổng camera không gắn với model: trao một lần.
// Loại thông điệp trao cổng lấy từ `@faibotic/policy/link` (bộ chuyển không nhập ORT; luật import cho riêng file
// này nhập `link`).
import { POLICY_WORKER_PORT } from '@faibotic/policy/link';

/** Thông điệp main → control.worker trao đầu control của cổng policy (lúc nạp lần đầu và sau mỗi lần gỡ). */
export interface PolicyPortInit {
  readonly type: 'policy-port';
  readonly port: MessagePort;
}

/** Thông điệp main → control.worker trao đầu control của cổng camera (đầu kia ở camera.worker). */
export interface CameraPortInit {
  readonly type: 'camera-port';
  readonly port: MessagePort;
}

export { POLICY_WORKER_PORT };

/** Phần `Worker` cần ở đây (để test trong Node). */
export interface WorkerLike {
  postMessage(message: unknown, transfer: Transferable[]): void;
  terminate(): void;
}

/** Cổng policy của một control.worker. */
export interface PolicyLinks {
  /** Có cổng policy chưa: chưa thì tạo policy.worker và trao cổng. Gọi trước `loadPolicy`. `true` khi vừa tạo. */
  ensure(): boolean;
  /** Sau `unloadPolicy`: kết thúc policy.worker cũ, tạo worker và cổng mới. */
  renew(): void;
  /** Kết thúc policy.worker; gọi nhiều lần không lỗi. */
  dispose(): void;
}

/**
 * Quản lý policy.worker của một control.worker. policy.worker (kéo theo ORT) chỉ tạo khi người dùng nạp policy
 * lần đầu, không tạo lúc mở Platform.
 */
export function policyLinks(
  control: Pick<WorkerLike, 'postMessage'>,
  spawn: () => WorkerLike,
  channel: () => MessageChannel = () => new MessageChannel(),
): PolicyLinks {
  let current: WorkerLike | null = null;
  const open = (): void => {
    const worker = spawn();
    const ch = channel();
    worker.postMessage({ type: POLICY_WORKER_PORT }, [ch.port2]);
    const init: PolicyPortInit = { type: 'policy-port', port: ch.port1 };
    control.postMessage(init, [ch.port1]);
    current = worker;
  };
  const close = (): void => {
    current?.terminate();
    current = null;
  };
  return {
    ensure: () => {
      if (current !== null) return false;
      open();
      return true;
    },
    renew: () => {
      close();
      open();
    },
    dispose: close,
  };
}

/** Trao cổng camera: đầu control cho control.worker, đầu kia cho camera.worker qua `connect`. */
export function connectCamera(
  control: Pick<WorkerLike, 'postMessage'>,
  connect: (port: MessagePort) => void,
  channel: () => MessageChannel = () => new MessageChannel(),
): void {
  const ch = channel();
  const init: CameraPortInit = { type: 'camera-port', port: ch.port1 };
  control.postMessage(init, [ch.port1]);
  connect(ch.port2);
}
