// SPDX-License-Identifier: Apache-2.0
// Phía control.worker của cổng camera (C8 `CameraImageRequest`/`CameraImageReply`, PLAN 3.12 mục 1): xin ảnh
// RGB8 đã resize cho một lần suy luận. Camera.worker lo resize và đổi màu; ở đây chỉ gửi, chờ đúng `seq`, và
// kiểm ảnh trả về (đủ camera, đúng cỡ đã xin, độ dài khớp, không vượt `MAX_IMAGE_BYTES`, mốc chụp không cũ
// quá `MAX_IMAGE_AGE_MS` và không ở sau mốc đã xin). Thiếu ảnh hoặc sai thì `camera.disconnected`; rollout vào
// `fault` ngay (mất cảm biến là dừng, không chạy tiếp các bước đã suy luận).
import type {
  CameraImageReply,
  CameraImageRequest,
  ImageRgb8,
  PolicyCameraSpec,
} from '@faibotic/contracts';
import { RuntimeFailure, failure } from '../errors.ts';
import { MAX_IMAGE_BYTES, type RolloutImageSource } from './controller.ts';

/** Phần `MessagePort` mà cổng camera dùng (trình duyệt và Node đều khớp). */
export interface CameraPortLike {
  postMessage(message: CameraImageRequest): void;
  addEventListener(type: 'message', listener: (ev: MessageEvent) => void): void;
  removeEventListener(type: 'message', listener: (ev: MessageEvent) => void): void;
  start?(): void;
}

/** Nguồn ảnh của rollout trên cổng camera; `close` gỡ bộ nghe và huỷ mọi lần chờ. */
export interface CameraPortSource {
  readonly images: RolloutImageSource;
  close(): void;
}

/**
 * Tuổi tối đa của khung so với mốc đã xin (`t − tCaptureMs`, ms). Ngưỡng tạm: 3 chu kỳ ở 30 Hz, chưa đo trên
 * kit. Khung cũ hơn coi như camera đóng băng.
 */
export const MAX_IMAGE_AGE_MS = 100;

/**
 * Sai số cho phép khi `tCaptureMs` lớn hơn mốc đã xin (ms). Ngưỡng tạm: hai luồng cùng đồng hồ
 * `timeOrigin + now` nên chỉ lệch do làm tròn; vượt mức này là khung không thuộc lần xin.
 */
export const MAX_IMAGE_FUTURE_MS = 2;

interface Waiter {
  readonly t: number;
  readonly cameras: readonly PolicyCameraSpec[];
  resolve(v: Readonly<Record<string, ImageRgb8>>): void;
  reject(e: Error): void;
}

const lost = (message: string, detail?: Readonly<Record<string, string | number | boolean>>) =>
  failure('camera.disconnected', message, detail);

/**
 * Kiểm một trả lời so với yêu cầu có mốc `t` (cùng đồng hồ với `tCaptureMs`); trả ảnh theo tên hoặc ném
 * `camera.disconnected`.
 */
export function checkCameraReply(
  cameras: readonly PolicyCameraSpec[],
  reply: CameraImageReply,
  t: number,
): Readonly<Record<string, ImageRgb8>> {
  const out: Record<string, ImageRgb8> = {};
  for (const c of cameras) {
    const img = reply.images[c.name];
    if (img === null || img === undefined) {
      throw lost(`camera ${c.name} chưa có khung`, { camera: c.name });
    }
    const { image, tCaptureMs } = img;
    if (
      !Number.isFinite(tCaptureMs) ||
      tCaptureMs > t + MAX_IMAGE_FUTURE_MS ||
      t - tCaptureMs > MAX_IMAGE_AGE_MS
    ) {
      throw lost(`khung camera ${c.name} không hợp thời điểm`, {
        camera: c.name,
        reason: tCaptureMs > t + MAX_IMAGE_FUTURE_MS ? 'future' : 'stale',
        ageMs: Number.isFinite(tCaptureMs) ? t - tCaptureMs : -1,
        maxAgeMs: MAX_IMAGE_AGE_MS,
      });
    }
    const bytes = image.width * image.height * 3;
    if (
      image.width !== c.width ||
      image.height !== c.height ||
      !(image.data instanceof Uint8Array) ||
      image.data.length !== bytes ||
      bytes > MAX_IMAGE_BYTES
    ) {
      throw lost(`ảnh camera ${c.name} sai cỡ`, {
        camera: c.name,
        width: image.width,
        height: image.height,
        expectedWidth: c.width,
        expectedHeight: c.height,
      });
    }
    out[c.name] = image;
  }
  return out;
}

/**
 * Nguồn ảnh của rollout trên cổng camera mà main trao cho control.worker. Mỗi lần xin một `seq` mới; trả lời
 * tới muộn (sau khi lần xin bị huỷ) bị bỏ.
 */
export function cameraPortSource(port: CameraPortLike): CameraPortSource {
  let seq = 0;
  const waiters = new Map<number, Waiter>();
  const listener = (ev: MessageEvent): void => {
    const m = ev.data as CameraImageReply | null;
    if (typeof m !== 'object' || m === null || m.type !== 'images' || typeof m.seq !== 'number') {
      return;
    }
    const w = waiters.get(m.seq);
    if (w === undefined) return;
    waiters.delete(m.seq);
    try {
      w.resolve(checkCameraReply(w.cameras, m, w.t));
    } catch (e) {
      w.reject(e instanceof Error ? e : lost(String(e)));
    }
  };
  port.addEventListener('message', listener);
  port.start?.();
  let closed = false;

  const images: RolloutImageSource = (req) =>
    new Promise((resolve, reject) => {
      if (closed) {
        reject(lost('cổng camera đã đóng'));
        return;
      }
      if (req.signal.aborted) {
        reject(new RuntimeFailure({ code: 'policy.aborted', message: 'đã huỷ' }));
        return;
      }
      const s = ++seq;
      const onAbort = (): void => {
        if (waiters.delete(s))
          reject(new RuntimeFailure({ code: 'policy.aborted', message: 'đã huỷ' }));
      };
      req.signal.addEventListener('abort', onAbort, { once: true });
      waiters.set(s, {
        t: req.tMs,
        cameras: req.cameras,
        resolve: (v) => {
          req.signal.removeEventListener('abort', onAbort);
          resolve(v);
        },
        reject: (e) => {
          req.signal.removeEventListener('abort', onAbort);
          reject(e);
        },
      });
      port.postMessage({ type: 'image', seq: s, t: req.tMs, cameras: req.cameras });
    });

  return {
    images,
    close: () => {
      closed = true;
      port.removeEventListener('message', listener);
      for (const w of waiters.values()) w.reject(lost('cổng camera đã đóng'));
      waiters.clear();
    },
  };
}
