// SPDX-License-Identifier: Apache-2.0
// Bộ mã hoá video thật: WebCodecs `VideoEncoder` + Mediabunny (MPL-2.0, dùng nguyên gói) đóng mp4.
// Cấu hình theo bài thử WP-301 (tools/spikes/codec/KET-QUA.md): `hardwareAcceleration: 'no-preference'`
// (không dùng 'prefer-hardware': Chrome giữ chunk H.264 tới `flush`), `latencyMode: 'realtime'`,
// keyframe mỗi `VIDEO_GOP` khung. Chỉ chạy trong trình duyệt (window hoặc worker).
import {
  BufferTarget,
  EncodedPacket,
  EncodedVideoPacketSource,
  Mp4OutputFormat,
  Output,
} from 'mediabunny';
import { readFramePixels } from './pixels.ts';
import {
  VIDEO_GOP,
  type VideoBackend,
  type VideoTrackConfig,
  type VideoTrackEncoder,
} from './video.ts';

/** Tuỳ chọn bộ mã hoá WebCodecs. */
export interface WebCodecsVideoOptions {
  /** `variable` (mặc định, bitrate đích) hoặc `quantizer` (QP cố định mỗi khung). */
  readonly bitrateMode?: 'variable' | 'quantizer';
  /** Bitrate đích (bit/s) cho `variable`; mặc định H.264 2 Mbps, AV1 1 Mbps như bài thử WP-301. */
  readonly bitrate?: number;
  /** QP cho `quantizer`: H.264 0–51, AV1 0–63. Mặc định H.264 28, AV1 40 (ước, chưa hiệu chỉnh). */
  readonly quantizer?: number;
  /** Mặc định `no-preference`. */
  readonly hardwareAcceleration?: HardwareAcceleration;
}

/** Chuỗi codec WebCodecs: H.264 High 4.0, AV1 Main 8 bit level 3.0 (như bài thử WP-301). */
export function codecString(codec: VideoTrackConfig['codec']): string {
  return codec === 'h264' ? 'avc1.640028' : 'av01.0.04M.08';
}

function encoderConfig(cfg: VideoTrackConfig, o: WebCodecsVideoOptions): VideoEncoderConfig {
  const h264 = cfg.codec === 'h264';
  const quantizer = o.bitrateMode === 'quantizer';
  return {
    codec: codecString(cfg.codec),
    width: cfg.width,
    height: cfg.height,
    framerate: cfg.fps,
    latencyMode: 'realtime',
    hardwareAcceleration: o.hardwareAcceleration ?? 'no-preference',
    bitrateMode: quantizer ? 'quantizer' : 'variable',
    ...(quantizer ? {} : { bitrate: o.bitrate ?? (h264 ? 2_000_000 : 1_000_000) }),
    ...(h264 ? { avc: { format: 'avc' as const } } : {}),
  };
}

class WebCodecsTrack implements VideoTrackEncoder {
  private sent = 0;
  private out = 0;
  private written = 0;
  private failure: Error | null = null;
  private range: boolean | null = null;
  private chain: Promise<void>;
  private readonly encoder: VideoEncoder;
  private readonly output: Output<Mp4OutputFormat, BufferTarget>;
  private readonly frameUs: number;
  private readonly encodeOptions: VideoEncoderEncodeOptions;
  private closed = false;

  constructor(
    private readonly cfg: VideoTrackConfig,
    o: WebCodecsVideoOptions,
  ) {
    this.frameUs = 1e6 / cfg.fps;
    const h264 = cfg.codec === 'h264';
    const q = o.quantizer ?? (h264 ? 28 : 40);
    this.encodeOptions =
      o.bitrateMode === 'quantizer'
        ? h264
          ? { avc: { quantizer: q } }
          : { av1: { quantizer: q } }
        : {};
    this.output = new Output({
      format: new Mp4OutputFormat({ fastStart: 'in-memory' }),
      target: new BufferTarget(),
    });
    const source = new EncodedVideoPacketSource(h264 ? 'avc' : 'av1');
    this.output.addVideoTrack(source, { frameRate: cfg.fps });
    this.chain = this.output.start();
    this.chain.catch((e: unknown) => this.fail(e));
    this.encoder = new VideoEncoder({
      output: (chunk, meta) => {
        this.out += 1;
        const fr = meta?.decoderConfig?.colorSpace?.fullRange;
        if (this.range === null && typeof fr === 'boolean') this.range = fr;
        this.written += chunk.byteLength;
        const packet = EncodedPacket.fromEncodedChunk(chunk);
        // Mediabunny cần gói theo thứ tự và có backpressure: nối tiếp từng `add`.
        this.chain = this.chain.then(() => source.add(packet, meta));
        this.chain.catch((e: unknown) => this.fail(e));
      },
      error: (e) => this.fail(e),
    });
    this.encoder.configure(encoderConfig(cfg, o));
  }

  private fail(e: unknown): void {
    this.failure ??= e instanceof Error ? e : new Error(String(e));
  }

  get queue(): number {
    return this.sent - this.out;
  }
  get bytes(): number {
    return this.written;
  }
  get fullRange(): boolean | null {
    return this.range;
  }
  get error(): Error | null {
    return this.failure;
  }

  encode(frame: VideoFrame, index: number): void {
    if (this.failure !== null) return;
    const f = new VideoFrame(frame, {
      timestamp: Math.round(index * this.frameUs),
      duration: Math.round(this.frameUs),
    });
    try {
      this.encoder.encode(f, { ...this.encodeOptions, keyFrame: index % VIDEO_GOP === 0 });
      this.sent += 1;
    } catch (e) {
      this.fail(e);
    } finally {
      f.close();
    }
  }

  async finish(): Promise<Uint8Array> {
    if (this.failure === null) {
      try {
        await this.encoder.flush();
      } catch (e) {
        this.fail(e);
      }
    }
    this.closeEncoder();
    await this.chain.catch(() => undefined);
    if (this.failure !== null) {
      await this.output.cancel().catch(() => undefined);
      throw this.failure;
    }
    await this.output.finalize();
    const buf = this.output.target.buffer;
    if (buf === null) throw new Error('Mediabunny không trả nội dung mp4');
    if (this.out !== this.sent) {
      throw new Error(`mp4 có ${this.out} khung, đã gửi ${this.sent} (${this.cfg.codec})`);
    }
    return new Uint8Array(buf);
  }

  private closeEncoder(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.encoder.state !== 'closed') this.encoder.close();
  }

  abort(): void {
    this.closeEncoder();
    void this.chain
      .catch(() => undefined)
      .then(() => this.output.cancel())
      .catch(() => undefined);
  }
}

/** `VideoBackend` dùng WebCodecs của trình duyệt. */
export function webCodecsVideo(opts: WebCodecsVideoOptions = {}): VideoBackend {
  return {
    async supported(cfg) {
      if (typeof VideoEncoder === 'undefined') return false;
      try {
        const r = await VideoEncoder.isConfigSupported(encoderConfig(cfg, opts));
        return r.supported === true;
      } catch {
        return false;
      }
    },
    open(cfg) {
      return new WebCodecsTrack(cfg, opts);
    },
    pixels: readFramePixels,
  };
}
