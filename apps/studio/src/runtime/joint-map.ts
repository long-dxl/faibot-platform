// SPDX-License-Identifier: Apache-2.0
// Ghép leader → follower và tần số teleop dùng chung cho màn Teleop và màn Ghi dữ liệu.
import type { JointMap } from '@faibotic/contracts';
import { MOTORS } from './motors.ts';

/** Tần số vòng teleop; dataset ghi cùng fps này (C5 record đòi bằng nhau). */
export const TELEOP_FPS = 30;

/** Ghép leader → follower SO-101: cùng tên khớp, hệ số 1, không lệch (khai tường minh theo C4). */
export const SO101_MAP: JointMap = {
  leaderType: 'so101_leader',
  followerType: 'so101_follower',
  rules: MOTORS.map((m) => ({ leader: m, follower: m, scale: 1, offset: 0 })),
};

/** Ba kiểu teleop Faibot M1 bằng một leader SO-101 (PLAN 3.15 mục C.4, đợt 1). */
export const M1_TELEOP_MODES = ['left', 'right', 'mirror'] as const;
export type M1TeleopMode = (typeof M1_TELEOP_MODES)[number];

/** Khớp leader SO-101 → hậu tố khớp một tay M1 (`<bên>_<hậu tố>`). */
const M1_ARM_OF: Readonly<Record<(typeof MOTORS)[number], string>> = {
  shoulder_pan: 'pan',
  shoulder_lift: 'shoulder',
  elbow_flex: 'elbow',
  wrist_flex: 'wrist_flex',
  wrist_roll: 'wrist_roll',
  gripper: 'gripper',
};

/** Khớp đổi chiều khi tay phải chạy đối xứng với tay trái (gương qua mặt phẳng giữa thân). */
const MIRRORED: ReadonlySet<string> = new Set(['shoulder_pan', 'wrist_roll']);

function armRules(side: 'left' | 'right', mirror: boolean): JointMap['rules'] {
  return MOTORS.map((m) => ({
    leader: m,
    follower: `${side}_${M1_ARM_OF[m]}`,
    scale: mirror && MIRRORED.has(m) ? -1 : 1,
    offset: 0,
  }));
}

/**
 * Ba bảng ghép định sẵn: leader lái tay trái, tay phải, hoặc cả hai tay đối xứng (tay phải là ảnh gương của tay trái).
 * Bảng chỉ có một phần khớp của M1: khớp ngoài bảng giữ vị trí lúc vào phiên (runtime), lift không bao giờ có trong
 * bảng (khoá, PLAN 3.15 mục B). Hệ số 1, lệch 0 là thiết kế ban đầu, chưa thử trên phần cứng: HAL vẫn kẹp theo giới hạn mềm và bảng ghép
 * của M1, nên bảng sai không vượt biên; chỉnh lại khi thử trên phần cứng.
 */
export const M1_MAPS: Readonly<Record<M1TeleopMode, JointMap>> = {
  left: { leaderType: 'so101_leader', followerType: 'faibot_m1', rules: armRules('left', false) },
  right: { leaderType: 'so101_leader', followerType: 'faibot_m1', rules: armRules('right', false) },
  mirror: {
    leaderType: 'so101_leader',
    followerType: 'faibot_m1',
    rules: [...armRules('left', false), ...armRules('right', true)],
  },
};

/** Tên kiểu teleop M1. */
export const M1_MODE_LABEL: Readonly<Record<M1TeleopMode, string>> = {
  left: 'Tay trái',
  right: 'Tay phải',
  mirror: 'Hai tay đối xứng',
};
