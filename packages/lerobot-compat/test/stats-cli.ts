// SPDX-License-Identifier: Apache-2.0
// Cầu cho T3.3 (tools/compat/tests/test_stats.py): đọc ca thử do Python ghi, tính stats bằng stats.ts,
// ghi kết quả JSON. Chạy: node packages/lerobot-compat/test/stats-cli.ts <thư mục ca>
/// <reference types="node" />
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  aggregateStats,
  computeEpisodeStats,
  sampleIndices,
  statsJson,
  type DatasetStats,
  type EpisodeColumn,
  type ImageU8,
} from '../src/dataset-v3/stats.ts';

interface VectorIn {
  kind: 'vector';
  dtype: 'float32' | 'float64' | 'int64' | 'int32' | 'bool';
  rows: number;
  dim: number;
  file: string;
}
interface ImageIn {
  kind: 'image';
  width: number;
  height: number;
  channels: number;
  count: number;
  file: string;
}
interface CaseIn {
  episodes: Record<string, VectorIn | ImageIn>[];
  sampleLengths: number[];
}

function readVector(dir: string, c: VectorIn): number[] {
  const buf = readFileSync(join(dir, c.file));
  const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
  switch (c.dtype) {
    case 'float32':
      return Array.from(new Float32Array(ab));
    case 'float64':
      return Array.from(new Float64Array(ab));
    case 'int64':
      return Array.from(new BigInt64Array(ab), Number);
    case 'int32':
      return Array.from(new Int32Array(ab));
    case 'bool':
      return Array.from(new Uint8Array(ab));
  }
}

function readImages(dir: string, c: ImageIn): ImageU8[] {
  const buf = new Uint8Array(readFileSync(join(dir, c.file)));
  const size = c.width * c.height * c.channels;
  return Array.from({ length: c.count }, (_, i) => ({
    width: c.width,
    height: c.height,
    channels: c.channels,
    data: buf.subarray(i * size, (i + 1) * size),
  }));
}

const dir = process.argv[2];
if (dir === undefined) throw new Error('cần thư mục ca thử');
const input = JSON.parse(readFileSync(join(dir, 'case.json'), 'utf8')) as CaseIn;
const t0 = performance.now();
const episodes: DatasetStats[] = input.episodes.map((ep) => {
  const cols: Record<string, EpisodeColumn> = {};
  for (const [k, c] of Object.entries(ep)) {
    cols[k] =
      c.kind === 'image'
        ? { kind: 'image', frames: readImages(dir, c) }
        : { kind: 'vector', dtype: c.dtype, rows: c.rows, dim: c.dim, data: readVector(dir, c) };
  }
  return computeEpisodeStats(cols);
});
// Gộp dần như LeRobotDatasetMetadata.save_episode: stats = aggregate_stats([stats, ep]).
let agg: DatasetStats | null = null;
for (const ep of episodes) agg = agg === null ? ep : aggregateStats([agg, ep]);
const ms = performance.now() - t0;
writeFileSync(
  join(dir, 'ts-out.json'),
  JSON.stringify({
    episodes,
    aggregate: agg,
    statsJson: agg === null ? null : statsJson(agg),
    sampleIndices: Object.fromEntries(input.sampleLengths.map((n) => [n, sampleIndices(n)])),
    ms,
  }),
);
