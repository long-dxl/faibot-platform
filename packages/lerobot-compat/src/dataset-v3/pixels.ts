// SPDX-License-Identifier: Apache-2.0
// Đọc điểm ảnh RGBA của `VideoFrame` cho stats video (WP-304b). Chỉ chạy trong trình duyệt.
import type { FramePixels } from './frame-spool.ts';

/**
 * Điểm ảnh RGBA của `frame` (không đóng khung): `copyTo` đổi sang RGBA (sRGB) khi trình duyệt hỗ trợ, không thì vẽ
 * lên `OffscreenCanvas` đúng cỡ (không co giãn).
 */
export async function readPixelsOf(frame: VideoFrame): Promise<FramePixels> {
  const width = frame.displayWidth;
  const height = frame.displayHeight;
  const vr = frame.visibleRect;
  if (vr !== null && vr.width === width && vr.height === height) {
    try {
      const opts = { format: 'RGBA', colorSpace: 'srgb' } as VideoFrameCopyToOptions;
      const data = new Uint8Array(frame.allocationSize(opts));
      await frame.copyTo(data, opts);
      if (data.length === width * height * 4) return { width, height, format: 'RGBA', data };
    } catch {
      // trình duyệt chưa đổi định dạng trong copyTo: vẽ lên canvas
    }
  }
  const canvas = new OffscreenCanvas(width, height);
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (ctx === null) throw new Error('không tạo được OffscreenCanvas 2D');
  ctx.drawImage(frame, 0, 0);
  const img = ctx.getImageData(0, 0, width, height, { colorSpace: 'srgb' });
  return {
    width,
    height,
    format: 'RGBA',
    data: new Uint8Array(img.data.buffer, img.data.byteOffset, img.data.byteLength),
  };
}

/**
 * Như `readPixelsOf` nhưng gọi đồng bộ được: `clone()` khung ngay, đóng bản sao khi xong. Việc đọc (có thể chặn
 * luồng vài ms khi trình duyệt chép từ GPU) dời sang task sau, không nằm trong lời gọi `addFrame`.
 */
export function readFramePixels(frame: VideoFrame): Promise<FramePixels> {
  const c = frame.clone();
  return new Promise<void>((r) => setTimeout(r, 0))
    .then(() => readPixelsOf(c))
    .finally(() => c.close());
}
