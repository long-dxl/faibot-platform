// SPDX-License-Identifier: Apache-2.0
// Ảnh cho policy (C8 `CameraImageRequest`/`CameraImageReply`, PLAN 3.12 mục 1): camera.worker lấy khung mới
// nhất có `tCaptureMs ≤ t` (không nhận quyền sở hữu khung), co giãn cả khung về đúng cỡ policy cần (không cắt),
// đổi RGBA sang RGB8 xếp HWC, trả bản sao với `data` chuyển bằng transfer. Không giao `VideoFrame`, không đổi
// kết quả `take` của recorder. Phần chọn khung và kiểm cỡ tách khỏi canvas để test trong Node.
//
// [chưa kiểm]: sai lệch do co giãn bằng canvas so với ảnh LeRobot đưa vào ACT; camera cùng cỡ với lúc ghi thì
// không co giãn (vẽ 1:1).
import type { CameraImage, CameraImageReply, CameraImageRequest } from '@faibotic/contracts';
import type { Closable, FrameSlot } from './frame-slot.ts';

/** Trần kích thước một ảnh trả cho policy (byte RGB8), ngưỡng tạm: 1920×1080×3, khớp trần của runtime. */
export const MAX_POLICY_IMAGE_BYTES = 1920 * 1080 * 3;

/** Đổi điểm ảnh RGBA (canvas `getImageData`) sang RGB8 xếp HWC; bỏ kênh alpha. */
export function rgbaToRgb8(rgba: ArrayLike<number>, pixels: number): Uint8Array {
  if (rgba.length !== pixels * 4) {
    throw new RangeError(`RGBA dài ${rgba.length}, cần ${pixels * 4} (${pixels} điểm ảnh)`);
  }
  const out = new Uint8Array(pixels * 3);
  for (let i = 0, j = 0; i < pixels; i++, j += 4) {
    const k = i * 3;
    out[k] = rgba[j]!;
    out[k + 1] = rgba[j + 1]!;
    out[k + 2] = rgba[j + 2]!;
  }
  return out;
}

/** Vẽ một khung về cỡ `width` x `height` rồi trả RGB8 (worker dùng OffscreenCanvas). */
export type RenderRgb8<F> = (frame: F, width: number, height: number) => Uint8Array;

/** Một camera đang mở trong worker: slot khung và việc nguồn đang phát hay không. */
export interface ImageCam<F extends Closable> {
  readonly slot: FrameSlot<F>;
  readonly streaming: boolean;
}

/** Lý do một camera không có ảnh trong trả lời (để báo lỗi rõ ở main; trả lời theo C8 vẫn là `null`). */
export interface ImageRefusal {
  readonly camera: string;
  readonly reason: 'too_large' | 'bad_size' | 'render_failed';
  readonly width: number;
  readonly height: number;
  readonly message: string;
}

/** Trả lời `image` cùng danh sách bộ đệm cần chuyển và các camera bị từ chối. */
export interface ImageResult {
  readonly reply: CameraImageReply;
  readonly transfer: readonly ArrayBuffer[];
  readonly refused: readonly ImageRefusal[];
}

/**
 * Phục vụ một `image`: với mỗi camera đã xin, khung mới nhất có `tCaptureMs ≤ t`, co giãn đúng cỡ, RGB8.
 * `null` khi camera chưa mở, chưa `streaming`, chưa có khung ≤ `t`, hoặc cỡ xin không hợp lệ hay vượt trần
 * (kèm một mục trong `refused`). `render` chạy đồng bộ ngay trong lời gọi, nên khung slot đang giữ không bị
 * đóng giữa chừng.
 */
export function serveImages<F extends Closable>(
  cams: ReadonlyMap<string, ImageCam<F>>,
  req: CameraImageRequest,
  render: RenderRgb8<F>,
): ImageResult {
  const images: Record<string, CameraImage | null> = {};
  const transfer: ArrayBuffer[] = [];
  const refused: ImageRefusal[] = [];
  for (const spec of req.cameras) {
    const { name, width, height } = spec;
    images[name] = null;
    if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1) {
      refused.push({
        camera: name,
        reason: 'bad_size',
        width,
        height,
        message: `cỡ ảnh ${width}x${height} không hợp lệ`,
      });
      continue;
    }
    if (width * height * 3 > MAX_POLICY_IMAGE_BYTES) {
      refused.push({
        camera: name,
        reason: 'too_large',
        width,
        height,
        message: `ảnh ${width}x${height} vượt trần ${MAX_POLICY_IMAGE_BYTES} byte (1920x1080 RGB)`,
      });
      continue;
    }
    const cam = cams.get(name);
    if (cam === undefined || !cam.streaming) continue;
    const got = cam.slot.peek(req.t);
    if (got === null) continue;
    let data: Uint8Array;
    try {
      data = render(got.frame, width, height);
    } catch (e) {
      refused.push({ camera: name, reason: 'render_failed', width, height, message: String(e) });
      continue;
    }
    if (data.length !== width * height * 3) {
      refused.push({
        camera: name,
        reason: 'render_failed',
        width,
        height,
        message: `ảnh dài ${data.length}, cần ${width * height * 3}`,
      });
      continue;
    }
    images[name] = { image: { width, height, data }, tCaptureMs: got.tCaptureMs };
    transfer.push(data.buffer as ArrayBuffer);
  }
  return { reply: { type: 'images', seq: req.seq, images }, transfer, refused };
}

/** Bộ vẽ của worker: một OffscreenCanvas dùng lại, đổi cỡ khi policy xin cỡ khác. */
export function canvasRenderer(): RenderRgb8<CanvasImageSource> {
  let canvas: OffscreenCanvas | null = null;
  let ctx: OffscreenCanvasRenderingContext2D | null = null;
  return (frame, width, height) => {
    if (canvas === null) {
      canvas = new OffscreenCanvas(width, height);
      ctx = canvas.getContext('2d', { willReadFrequently: true });
    }
    if (ctx === null) throw new Error('OffscreenCanvas không có ngữ cảnh 2d');
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
    }
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    // Co giãn cả khung vào toàn bộ canvas (không cắt, không giữ tỉ lệ), đúng như C8 yêu cầu.
    ctx.drawImage(frame, 0, 0, width, height);
    return rgbaToRgb8(ctx.getImageData(0, 0, width, height).data, width * height);
  };
}
