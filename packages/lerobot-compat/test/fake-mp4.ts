// SPDX-License-Identifier: Apache-2.0
// mp4 giả cho test Node (Node không có WebCodecs): khung là gói H.264 giả (một NAL độ dài `sampleBytes`), đóng gói
// bằng chính Mediabunny `Mp4OutputFormat({ fastStart: 'in-memory' })` như `webcodecs.ts`, nên cấu trúc box (moov,
// stsz, stts, stsc, stco, mdat) là thật và `verifyDataset` đếm khung từ đó. Thêm một box `free` cuối file mang
// nhãn để test đọc lại (`fakeMp4Tag`).
import {
  BufferTarget,
  EncodedPacket,
  EncodedVideoPacketSource,
  Mp4OutputFormat,
  Output,
} from 'mediabunny';

/** avcC giả (SPS/PPS hợp lệ về cú pháp) cho `decoderConfig.description`. */
const SPS = [
  0x67, 0x64, 0x00, 0x1f, 0xac, 0xd9, 0x40, 0x50, 0x05, 0xbb, 0x01, 0x10, 0x00, 0x00, 0x03, 0x00,
  0x10, 0x00, 0x00, 0x03, 0x03, 0xc0, 0xf1, 0x83, 0x19, 0x60,
];
const PPS = [0x68, 0xeb, 0xe3, 0xcb, 0x22, 0xc0];
const AVCC = new Uint8Array([
  1,
  0x64,
  0,
  0x1f,
  0xff,
  0xe1,
  0,
  SPS.length,
  ...SPS,
  1,
  0,
  PPS.length,
  ...PPS,
]);

/** Cấu hình tối thiểu. */
export interface FakeMp4Config {
  readonly width: number;
  readonly height: number;
  readonly fps: number;
}

/**
 * mp4 `frames` khung, keyframe mỗi 2 khung, timestamp `i / fps`. `sampleBytes` (mặc định 1500) là cỡ mỗi khung:
 * mdat chiếm phần lớn file như mp4 thật. `tag` ghi vào box `free` cuối file.
 */
export async function fakeMp4(
  cfg: FakeMp4Config,
  frames: number,
  tag = '',
  sampleBytes = 1500,
): Promise<Uint8Array> {
  const output = new Output({
    format: new Mp4OutputFormat({ fastStart: 'in-memory' }),
    target: new BufferTarget(),
  });
  const source = new EncodedVideoPacketSource('avc');
  output.addVideoTrack(source, { frameRate: cfg.fps });
  await output.start();
  for (let i = 0; i < frames; i++) {
    const data = new Uint8Array(sampleBytes);
    new DataView(data.buffer).setUint32(0, sampleBytes - 4);
    data[4] = i % 2 === 0 ? 0x65 : 0x41;
    for (let j = 5; j < sampleBytes; j++) data[j] = (i * 31 + j) & 0xff;
    const packet = new EncodedPacket(data, i % 2 === 0 ? 'key' : 'delta', i / cfg.fps, 1 / cfg.fps);
    await source.add(
      packet,
      i === 0
        ? {
            decoderConfig: {
              codec: 'avc1.64001f',
              codedWidth: cfg.width,
              codedHeight: cfg.height,
              description: AVCC,
            },
          }
        : undefined,
    );
  }
  await output.finalize();
  const body = new Uint8Array(output.target.buffer as ArrayBuffer);
  if (tag === '') return body;
  const t = new TextEncoder().encode(tag);
  const out = new Uint8Array(body.byteLength + 8 + t.byteLength);
  out.set(body);
  const dv = new DataView(out.buffer);
  dv.setUint32(body.byteLength, 8 + t.byteLength);
  out.set([0x66, 0x72, 0x65, 0x65], body.byteLength + 4); // 'free'
  out.set(t, body.byteLength + 8);
  return out;
}

/** Nhãn trong box `free` cuối file của `fakeMp4`; không có thì chuỗi rỗng. */
export function fakeMp4Tag(file: Uint8Array | null | undefined): string {
  if (file === null || file === undefined) return '';
  const dv = new DataView(file.buffer, file.byteOffset, file.byteLength);
  let o = 0;
  let last = '';
  while (o + 8 <= file.byteLength) {
    const size = dv.getUint32(o);
    if (size < 8) break;
    const type = String.fromCharCode(...file.subarray(o + 4, o + 8));
    last = type === 'free' ? new TextDecoder().decode(file.subarray(o + 8, o + size)) : '';
    o += size;
  }
  return last;
}
