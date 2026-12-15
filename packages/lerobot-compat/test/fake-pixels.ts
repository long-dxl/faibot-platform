// SPDX-License-Identifier: Apache-2.0
// Điểm ảnh giả tất định cho `VideoBackend.pixels` trong test Node (Node không có `VideoFrame`). Công thức trùng
// `tools/compat/tests/test_dataset_v3_stats.py` (`pattern`) để LeRobot Python tính lại stats ảnh từ cùng khung.
import type { FramePixels } from '../src/dataset-v3/index.ts';

const bases = new Map<string, Uint8Array>();

/** Ảnh RGB HWC uint8 của khung có hạt giống `seed`: `(7x + 13y + 61c + 29·seed + ⌊xy/8⌋) mod 256`. */
export function patternRgb(width: number, height: number, seed: number): Uint8Array {
  const k = `${width}x${height}`;
  let base = bases.get(k);
  if (base === undefined) {
    base = new Uint8Array(width * height * 3);
    let o = 0;
    for (let y = 0; y < height; y++)
      for (let x = 0; x < width; x++)
        for (let c = 0; c < 3; c++) base[o++] = (x * 7 + y * 13 + c * 61 + ((x * y) >> 3)) & 255;
    bases.set(k, base);
  }
  const off = (seed * 29) & 255;
  const out = new Uint8Array(base.length);
  for (let i = 0; i < base.length; i++) out[i] = ((base[i] as number) + off) & 255;
  return out;
}

/** `pixels` giả: khung mang `seed` (mặc định 0) thì trả ảnh `patternRgb`; đọc đồng bộ như bản trình duyệt. */
export function fakePixels(frame: VideoFrame): Promise<FramePixels> {
  const f = frame as unknown as { displayWidth: number; displayHeight: number; seed?: number };
  const width = f.displayWidth;
  const height = f.displayHeight;
  const data = patternRgb(width, height, f.seed ?? 0);
  return Promise.resolve({ width, height, format: 'RGB', data });
}
