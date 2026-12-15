// SPDX-License-Identifier: Apache-2.0
// Ma trận cấu hình của bài thử codec.
import type { CodecCase } from './protocol.ts';

/** H.264 High 4.0 (Baseline 3.1 của bài thử GĐ0 chỉ khác profile) và AV1 Main 8 bit, ba chế độ phần cứng. */
export function makeCase(label: CodecCase['label'], hw: HardwareAcceleration): CodecCase {
  const h264 = label === 'H.264';
  const tag = hw === 'prefer-software' ? 'sw' : hw === 'prefer-hardware' ? 'hw' : 'auto';
  return {
    id: `${h264 ? 'h264' : 'av1'}-${tag}`,
    label,
    codec: h264 ? 'avc1.640028' : 'av01.0.04M.08',
    mux: h264 ? 'avc' : 'av1',
    bitrate: h264 ? 2_000_000 : 1_000_000,
    hardwareAcceleration: hw,
  };
}

export const ALL_CASES: readonly CodecCase[] = (['H.264', 'AV1'] as const).flatMap((label) =>
  (['prefer-software', 'prefer-hardware', 'no-preference'] as const).map((hw) =>
    makeCase(label, hw),
  ),
);
