// SPDX-License-Identifier: Apache-2.0
// Phía main: nghe lỗi của recorder.worker để hiện lỗi riêng thay vì im lặng.
import type { RecorderFailed } from './boot.ts';

/**
 * Nghe lỗi của recorder.worker: khởi động lỗi (`failed`), lỗi chưa bắt (`error`), thông điệp không giải mã được
 * (`messageerror`). Tách ra để test với một `EventTarget` giả.
 */
export function watchRecorder(
  recorder: Pick<Worker, 'addEventListener'>,
  onFail: (reason: string) => void,
): void {
  recorder.addEventListener('message', (e: MessageEvent<RecorderFailed | object>) => {
    const d = e.data;
    if ('type' in d && d.type === 'failed') onFail(d.reason);
  });
  recorder.addEventListener('error', (e: ErrorEvent) => {
    e.preventDefault?.();
    onFail(`worker_error: ${e.message ?? ''}`.trim());
  });
  recorder.addEventListener('messageerror', () => onFail('message_error'));
}
