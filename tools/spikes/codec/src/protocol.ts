// SPDX-License-Identifier: Apache-2.0
// Thông điệp giữa trang thử codec và worker mã hoá (một worker cho mỗi camera, như Studio).

/** Một cấu hình trong ma trận. */
export interface CodecCase {
  /** Tên ngắn, dùng làm tên file. */
  readonly id: string;
  readonly label: 'H.264' | 'AV1';
  /** Chuỗi codec WebCodecs. */
  readonly codec: string;
  /** Codec của Mediabunny cho `EncodedVideoPacketSource`. */
  readonly mux: 'avc' | 'av1';
  readonly bitrate: number;
  readonly hardwareAcceleration: HardwareAcceleration;
}

/** Trang gửi worker: mã hoá một camera. */
export interface EncodeRequest {
  readonly case: CodecCase;
  readonly camera: number;
  readonly width: number;
  readonly height: number;
  readonly fps: number;
  readonly frames: number;
  /** Keyframe mỗi `gop` khung (LeRobot: g=2). */
  readonly gop: number;
}

/** Worker trả về: số đo và file mp4. */
export interface EncodeReply {
  readonly id: string;
  readonly camera: number;
  readonly supported: boolean;
  readonly error?: string;
  readonly frames: number;
  readonly keyframes: number;
  /** Độ trễ từ lúc gọi `encode` tới lúc nhận chunk (ms). */
  readonly latencyP50: number;
  readonly latencyP95: number;
  readonly latencyMax: number;
  /** Hàng đợi mã hoá lớn nhất thấy được. */
  readonly maxQueue: number;
  /** Số khung bị trễ hạn (khung tạo ra muộn hơn hạn tuyệt đối 1/fps quá 1 khung). */
  readonly lateFrames: number;
  /** Thời gian tường từ khung đầu tới khi đóng file xong (ms). */
  readonly wallMs: number;
  readonly bytes: number;
  readonly mp4?: ArrayBuffer;
  /** Mô tả cấu hình encoder thực dùng (`isConfigSupported`). */
  readonly config?: string;
}
