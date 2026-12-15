// SPDX-License-Identifier: Apache-2.0
/** Tên motor SO-101 theo thứ tự ID 1–6 (so_follower.py v0.6.1). */
export const MOTORS = [
  'shoulder_pan',
  'shoulder_lift',
  'elbow_flex',
  'wrist_flex',
  'wrist_roll',
  'gripper',
] as const;

/** Một motor SO-101. */
export type Motor = (typeof MOTORS)[number];
