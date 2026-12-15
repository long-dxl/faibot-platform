// SPDX-License-Identifier: Apache-2.0
// API chạy trong Node cho dataset tổng hợp: tạo cảnh theo seed, chạy Tự xếp, ghi mỗi khung
// 6 góc khớp (radian và đơn vị LeRobot) và vị trí khối. Mã mới, không có trong F012.
import { toLeRobot, type Q, type V3 } from '@faibotic/kinematics';
import { inBox } from './scene.ts';
import { Sim } from './sim.ts';

/** Trạng thái một khối tại một khung. */
export interface CubeState {
  readonly id: number;
  readonly color: string;
  readonly p: V3;
  readonly q: Q;
  readonly held: boolean;
  readonly inBox: boolean;
}

/** Một khung ghi được. */
export interface TabletopFrame {
  /** Số thứ tự khung, bắt đầu từ 0. */
  readonly index: number;
  /** Thời điểm (giây) tính từ đầu episode. */
  readonly t: number;
  /** 6 góc khớp của mô hình (radian), thứ tự `SO101_MOTORS`. */
  readonly q: readonly number[];
  /** `observation.state`: 6 giá trị đơn vị LeRobot (độ; gripper 0–100). */
  readonly state: readonly number[];
  /** `action`: trạng thái của khung kế tiếp (khung cuối lặp lại chính nó). */
  readonly action: readonly number[];
  readonly cubes: readonly CubeState[];
  readonly inBoxCount: number;
}

/** Tuỳ chọn ghi một episode Tự xếp. */
export interface EpisodeOptions {
  /** Tần số ghi (mặc định 30, như LeRobot). */
  readonly fps?: number;
  /** Tần số bước mô phỏng (mặc định 60, như test F012); phải là bội của `fps`. */
  readonly simHz?: number;
  /** Dừng sau số giây này nếu Tự xếp chưa xong (mặc định 120). */
  readonly maxSeconds?: number;
  /** Số giây ghi thêm sau khi Tự xếp xong (mặc định 0,5). */
  readonly tailSeconds?: number;
}

/** Kết quả một episode. */
export interface Episode {
  readonly seed: number;
  readonly fps: number;
  readonly frames: readonly TabletopFrame[];
  readonly success: boolean;
}

function snapshot(sim: Sim, index: number, t: number): Omit<TabletopFrame, 'action'> {
  const q = sim.q.slice();
  return {
    index,
    t,
    q,
    state: toLeRobot(q),
    cubes: sim.cubes.map((c) => ({
      id: c.id,
      color: c.color,
      p: [...c.p] as V3,
      q: [...c.q] as Q,
      held: c.held,
      inBox: inBox(c),
    })),
    inBoxCount: sim.inBoxCount,
  };
}

/** Tạo cảnh theo seed, chạy Tự xếp và ghi quỹ đạo. Tất định: cùng seed và tuỳ chọn cho cùng kết quả. */
export function recordAutoEpisode(seed: number, opts: EpisodeOptions = {}): Episode {
  const fps = opts.fps ?? 30;
  const simHz = opts.simHz ?? 60;
  const sub = simHz / fps;
  if (!Number.isInteger(sub) || sub < 1) throw new RangeError('simHz phải là bội của fps');
  const maxFrames = Math.round((opts.maxSeconds ?? 120) * fps);
  const tailFrames = Math.round((opts.tailSeconds ?? 0.5) * fps);
  const sim = new Sim(seed);
  sim.startAuto();
  const raw: Omit<TabletopFrame, 'action'>[] = [snapshot(sim, 0, 0)];
  let tail = -1;
  for (let i = 1; i < maxFrames && tail !== 0; i++) {
    for (let s = 0; s < sub; s++) sim.step(1 / simHz);
    raw.push(snapshot(sim, i, i / fps));
    if (tail < 0 && sim.autoDone) tail = tailFrames;
    else if (tail > 0) tail--;
  }
  const frames = raw.map((f, i) => ({ ...f, action: (raw[i + 1] ?? f).state }));
  return { seed, fps, frames, success: sim.inBoxCount === 4 };
}
