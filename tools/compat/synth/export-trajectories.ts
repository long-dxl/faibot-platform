// SPDX-License-Identifier: Apache-2.0
// WP-309, bước 1: chạy Tự xếp của cảnh tabletop (packages/sim) theo seed, xuất quỹ đạo 30 Hz ra JSON
// để write_dataset.py ghi bằng LeRobotDataset 0.6.1. Tất định: cùng seed cho cùng file.
// Chạy: node tools/compat/synth/export-trajectories.ts <thư mục ra> [số episode] [seed đầu]
/// <reference types="node" />
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fk, SO101_MOTORS, tcpOf, CUBE } from '../../../packages/kinematics/src/index.ts';
import * as tabletop from '../../../packages/sim/src/tabletop/index.ts';

/** Định dạng file quỹ đạo; write_dataset.py từ chối bản khác. */
export const TRAJECTORY_FORMAT = 'faibotic-synth/trajectory@1';

const round = (x: number): number => Math.round(x * 1e5) / 1e5;

/** Một episode ở dạng ghi ra file. */
export interface TrajectoryFile {
  readonly format: typeof TRAJECTORY_FORMAT;
  readonly seed: number;
  readonly fps: number;
  readonly success: boolean;
  readonly motors: readonly string[];
  readonly scene: { readonly box: typeof tabletop.BOX; readonly cube: number };
  readonly frames: readonly {
    readonly t: number;
    readonly state: readonly number[];
    readonly action: readonly number[];
    /** Vị trí thế giới (m, làm tròn 1e-5) của mọi body theo thứ tự cây động học; chỉ để vẽ ảnh. */
    readonly bodies: readonly (readonly number[])[];
    readonly tcp: readonly number[];
    readonly cubes: readonly {
      readonly color: string;
      readonly p: readonly number[];
      readonly held: boolean;
    }[];
  }[];
}

/** Ghi lại một episode Tự xếp theo seed. */
export function trajectory(seed: number): TrajectoryFile {
  const ep = tabletop.recordAutoEpisode(seed);
  return {
    format: TRAJECTORY_FORMAT,
    seed,
    fps: ep.fps,
    success: ep.success,
    motors: SO101_MOTORS.map((m) => `${m}.pos`),
    scene: { box: tabletop.BOX, cube: CUBE },
    frames: ep.frames.map((f) => ({
      t: f.t,
      state: f.state,
      action: f.action,
      bodies: fk(f.q).map((b) => b.p.map(round)),
      tcp: tcpOf(f.q).p.map(round),
      cubes: f.cubes.map((c) => ({ color: c.color, p: c.p.map(round), held: c.held })),
    })),
  };
}

function main(argv: readonly string[]): void {
  const [out, countArg = '24', firstArg = '1'] = argv;
  if (out === undefined) throw new Error('cần thư mục ra');
  const count = Number(countArg);
  const first = Number(firstArg);
  if (!Number.isInteger(count) || count < 1 || !Number.isInteger(first))
    throw new Error('số episode/seed sai');
  mkdirSync(out, { recursive: true });
  let frames = 0;
  for (let k = 0; k < count; k++) {
    const seed = first + k;
    const tr = trajectory(seed);
    if (!tr.success) throw new Error(`seed ${seed}: Tự xếp không xong`);
    frames += tr.frames.length;
    writeFileSync(join(out, `episode_${String(k).padStart(3, '0')}.json`), JSON.stringify(tr));
  }
  console.log(`${count} episode, ${frames} khung → ${out}`);
}

if (import.meta.main) main(process.argv.slice(2));
