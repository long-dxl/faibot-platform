// SPDX-License-Identifier: Apache-2.0
// Mã hoá ảnh RGB8 (C11 `ImageRgb8`) trước khi gửi bridge (C13).
// - PNG (mặc định): không mất dữ liệu; bridge giải mã ra đúng từng byte ảnh gốc. Tự viết bằng
//   `CompressionStream('deflate')` (có sẵn trong trình duyệt và Node), không qua canvas nên không bị quản lý màu
//   hay nhân alpha làm lệch điểm ảnh. Bộ lọc Sub cho mỗi hàng.
// - JPEG: qua `OffscreenCanvas.convertToBlob`; chỉ có trong trình duyệt. Chưa đạt ngưỡng action của T6.5 trên model
//   thử, nên chỉ bật khi đã đo lại trên model thật.
// - raw: RGB8 HWC nguyên vẹn, lớn nhất.
import type { BridgeImageEncoding, ImageRgb8 } from '@faibotic/contracts';

/** Hàm mã hoá ảnh; trả byte theo `encoding`. */
export type ImageEncoder = (image: ImageRgb8) => Promise<Uint8Array>;

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(parts: readonly Uint8Array[]): number {
  let c = 0xffffffff;
  for (const p of parts) {
    for (let i = 0; i < p.length; i++) c = (CRC_TABLE[(c ^ (p[i] ?? 0)) & 0xff] ?? 0) ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Uint8Array): Uint8Array {
  const t = new TextEncoder().encode(type);
  const out = new Uint8Array(12 + data.length);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, data.length);
  out.set(t, 4);
  out.set(data, 8);
  dv.setUint32(8 + data.length, crc32([t, data]));
  return out;
}

async function deflate(data: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([data as Uint8Array<ArrayBuffer>])
    .stream()
    .pipeThrough(new CompressionStream('deflate'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

function checkImage(img: ImageRgb8): void {
  if (img.data.length !== img.width * img.height * 3 || img.width <= 0 || img.height <= 0) {
    throw new RangeError('ảnh RGB8 sai cỡ');
  }
}

/** PNG RGB8 không mất dữ liệu. */
export async function encodePng(img: ImageRgb8): Promise<Uint8Array> {
  checkImage(img);
  const { width: w, height: h, data } = img;
  const stride = w * 3;
  const filtered = new Uint8Array(h * (stride + 1));
  for (let y = 0; y < h; y++) {
    const src = y * stride;
    const dst = y * (stride + 1);
    filtered[dst] = 1; // bộ lọc Sub: mỗi byte trừ byte cùng kênh ở điểm ảnh bên trái
    for (let x = 0; x < stride; x++) {
      const left = x >= 3 ? (data[src + x - 3] ?? 0) : 0;
      filtered[dst + 1 + x] = ((data[src + x] ?? 0) - left) & 0xff;
    }
  }
  const ihdr = new Uint8Array(13);
  const dv = new DataView(ihdr.buffer);
  dv.setUint32(0, w);
  dv.setUint32(4, h);
  ihdr.set([8, 2, 0, 0, 0], 8); // 8 bit, RGB, deflate, bộ lọc chuẩn, không xen dòng
  const sig = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const parts = [
    sig,
    chunk('IHDR', ihdr),
    chunk('IDAT', await deflate(filtered)),
    chunk('IEND', new Uint8Array()),
  ];
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

/** RGB8 HWC nguyên vẹn. */
export function encodeRaw(img: ImageRgb8): Promise<Uint8Array> {
  checkImage(img);
  return Promise.resolve(img.data);
}

/** JPEG qua `OffscreenCanvas` (chỉ trong trình duyệt hoặc worker); `quality` 0..1. */
export function jpegEncoder(quality = 0.9): ImageEncoder {
  return async (img) => {
    checkImage(img);
    if (typeof OffscreenCanvas === 'undefined')
      throw new Error('môi trường không có OffscreenCanvas');
    const rgba = new Uint8ClampedArray(img.width * img.height * 4);
    for (let i = 0, j = 0; i < img.data.length; i += 3, j += 4) {
      rgba[j] = img.data[i] ?? 0;
      rgba[j + 1] = img.data[i + 1] ?? 0;
      rgba[j + 2] = img.data[i + 2] ?? 0;
      rgba[j + 3] = 255;
    }
    const canvas = new OffscreenCanvas(img.width, img.height);
    const ctx = canvas.getContext('2d');
    if (ctx === null) throw new Error('không tạo được 2d context');
    ctx.putImageData(new ImageData(rgba, img.width, img.height), 0, 0);
    const blob = await canvas.convertToBlob({ type: 'image/jpeg', quality });
    return new Uint8Array(await blob.arrayBuffer());
  };
}

/** Bộ mã hoá mặc định cho một kiểu mã hoá. */
export function defaultEncoder(encoding: BridgeImageEncoding, jpegQuality = 0.9): ImageEncoder {
  if (encoding === 'png') return encodePng;
  if (encoding === 'raw') return encodeRaw;
  return jpegEncoder(jpegQuality);
}
