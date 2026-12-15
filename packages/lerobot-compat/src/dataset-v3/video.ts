// SPDX-License-Identifier: Apache-2.0
// Phần video của writer v3: giao diện bộ mã hoá một camera (cài đặt WebCodecs + Mediabunny ở
// `webcodecs.ts`, bản giả trong test Node), kiểm đặc trưng video, và khối `info` của `info.json`
// như `get_video_info` của lerobot 0.6.1 (`datasets/video_utils.py`).
import type { VideoCodec } from '@faibotic/contracts';
import type { FramePixels } from './frame-spool.ts';

/** Keyframe mỗi 2 khung, như `VideoEncoderConfig.g` mặc định của LeRobot 0.6.1 (ADR 0008 mục 6). */
export const VIDEO_GOP = 2;

/** Cấu hình mã hoá một camera. */
export interface VideoTrackConfig {
  readonly codec: VideoCodec;
  readonly width: number;
  readonly height: number;
  readonly fps: number;
}

/** Bộ mã hoá một camera cho một episode: nhận khung theo thứ tự, ra một file mp4. */
export interface VideoTrackEncoder {
  /**
   * Mã hoá khung thứ `index` (0, 1, …) của episode; timestamp trong mp4 là `index / fps`, keyframe ở
   * khung chẵn. Không giữ `frame`: bên gọi đóng ngay sau khi hàm trả về.
   */
  encode(frame: VideoFrame, index: number): void;
  /** Khung đã gửi mà chưa ra chunk (gồm `encodeQueueSize`). */
  readonly queue: number;
  /** Byte đã mã hoá đang giữ trong RAM. */
  readonly bytes: number;
  /**
   * Luồng mã hoá dải màu đầy đủ (`VideoColorSpace.fullRange` trong `decoderConfig` của chunk đầu);
   * `null` khi bộ mã hoá không báo. Quyết `video.pix_fmt` FFmpeg đọc ra (`yuvj420p` với H.264).
   */
  readonly fullRange: boolean | null;
  /** Lỗi bất đồng bộ của bộ mã hoá hoặc mux; `null` khi chưa lỗi. */
  readonly error: Error | null;
  /** Xả bộ mã hoá, đóng mp4, trả nội dung file. Ném khi đã lỗi. */
  finish(): Promise<Uint8Array>;
  /** Huỷ, bỏ mọi thứ đã mã hoá. Gọi nhiều lần không lỗi. */
  abort(): void;
}

/** Nguồn bộ mã hoá. */
export interface VideoBackend {
  /** Trình duyệt mã hoá được cấu hình này không (`VideoEncoder.isConfigSupported`). */
  supported(cfg: VideoTrackConfig): Promise<boolean>;
  open(cfg: VideoTrackConfig): VideoTrackEncoder;
  /**
   * Đọc điểm ảnh RGB của khung để tính stats video (WP-304b). Writer gọi đồng bộ trong `addFrame`, trước khi
   * đóng `frame`; cài đặt cần giữ khung lâu hơn thì tự `clone()` và tự đóng bản sao. Không có thì writer từ
   * chối mở dataset có camera (`dataset.codec_unsupported`): LeRobot luôn có stats ảnh.
   */
  pixels?(frame: VideoFrame): Promise<FramePixels>;
}

/** Một đặc trưng video đã kiểm. */
export interface VideoFeature {
  readonly key: string;
  readonly camera: string;
  readonly width: number;
  readonly height: number;
}

/** Tiền tố tên đặc trưng ảnh của LeRobot (`OBS_IMAGES`). */
export const IMAGES_PREFIX = 'observation.images.';

/** `pix_fmt` WebCodecs ra cho H.264 High và AV1 Main 8 bit, dải màu giới hạn. */
export const VIDEO_PIX_FMT = 'yuv420p';

/**
 * `pix_fmt` mà PyAV báo cho luồng (`get_video_info`): bộ giải mã H.264 của FFmpeg báo `yuvj420p`
 * khi luồng đánh dấu dải màu đầy đủ (Chromium trên Linux, đo 21/11 trên Ubuntu); dav1d (AV1) vẫn
 * báo `yuv420p`.
 */
export function videoPixFmt(codec: VideoCodec, fullRange: boolean | null): string {
  return codec === 'h264' && fullRange === true ? 'yuvj420p' : VIDEO_PIX_FMT;
}

/**
 * Khối `info` của một đặc trưng video trong `info.json`, đúng thứ tự khoá của `get_video_info`:
 * phần đọc từ luồng (`video.height` … `video.channels`), `has_audio`, phần cấu hình bộ mã hoá mà
 * ta biết chắc (`video.g`), rồi `is_depth_map`.
 */
export function videoInfo(
  v: VideoFeature,
  codec: VideoCodec,
  fps: number,
  pixFmt: string = VIDEO_PIX_FMT,
): Record<string, unknown> {
  return {
    'video.height': v.height,
    'video.width': v.width,
    'video.codec': codec,
    'video.pix_fmt': pixFmt,
    'video.fps': fps,
    'video.channels': 3,
    has_audio: false,
    'video.g': VIDEO_GOP,
    is_depth_map: false,
  };
}
