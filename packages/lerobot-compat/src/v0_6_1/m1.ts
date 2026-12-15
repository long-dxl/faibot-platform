// SPDX-License-Identifier: Apache-2.0
// Dataset LeRobot v3.0 của Faibot M1 (2 tay + lift + camera) theo quy ước `lerobot-record` 0.6.1:
// - `robot_type = 'faibot_m1'` (LeRobot không có lớp M1; `robot.name` là tên loại plugin, như `worker/meta.ts`);
// - `action`, `observation.state`: float32, `shape [15]`, `names` `<khớp>.pos` theo thứ tự `spec.all_joint_names()`
//   của SDK M1 (tay trái, tay phải, lift), trùng `M1_JOINTS` của hal;
// - mỗi camera `observation.images.<tên>` dạng video, `shape [height, width, 3]`; thứ tự khoá như
//   `combine_feature_dicts(action, observation)`: action, observation.state, rồi camera theo thứ tự cấu hình.
// Đơn vị là đơn vị của `ArmDevice` M1 (hal README): khớp quay theo độ, kẹp 0–100 %, lift % hành trình. LeRobot 0.6.1
// không có chỗ ghi đơn vị trong `info.json` (`DatasetInfo.from_dict` bỏ khoá lạ), nên đơn vị nằm ở `M1_JOINT_UNITS`
// và README của gói. File này không nhập parquet hay dataset-v3 (đường xuất `.` phải nhẹ).
import type { DatasetMeta, FeatureDef, FeatureSpec } from '@faibotic/contracts';

/** `robot_type` trong `info.json` của dataset M1. */
export const M1_DATASET_ROBOT_TYPE = 'faibot_m1';

/** Khớp mỗi tay theo thứ tự SDK v0.5 (`ARM_JOINTS` + gripper, AM-ARM200 6+1). */
const ARM = [
  'pan',
  'shoulder',
  'elbow',
  'wrist_flex',
  'wrist_yaw',
  'wrist_roll',
  'gripper',
] as const;

/** 15 khớp theo thứ tự `spec.all_joint_names()`: tay trái, tay phải, lift. */
export const M1_DATASET_JOINTS: readonly string[] = Object.freeze([
  ...ARM.map((j) => `left_${j}`),
  ...ARM.map((j) => `right_${j}`),
  'lift',
]);

/** `names` của `action` và `observation.state`: `<khớp>.pos`, cùng thứ tự `M1_DATASET_JOINTS`. */
export const M1_DATASET_NAMES: readonly string[] = Object.freeze(
  M1_DATASET_JOINTS.map((j) => `${j}.pos`),
);

/** Đơn vị một cột: độ; phần trăm độ mở kẹp (0–100); phần trăm hành trình lift (0 = 0 m, 100 = 0,45 m). */
export type M1Unit = 'deg' | 'percent_open' | 'percent_travel';

/** Đơn vị từng khớp trong dataset (giá trị `ArmDevice` M1 ghi thẳng, không quy đổi). */
export const M1_JOINT_UNITS: Readonly<Record<string, M1Unit>> = Object.freeze(
  Object.fromEntries(
    M1_DATASET_JOINTS.map((j): [string, M1Unit] => [
      j,
      j === 'lift' ? 'percent_travel' : j.endsWith('_gripper') ? 'percent_open' : 'deg',
    ]),
  ),
);

/** Một camera của dataset M1 (ví dụ `head`, `left_wrist`, `right_wrist`). */
export interface M1Camera {
  readonly name: string;
  readonly width: number;
  readonly height: number;
}

/** Tham số dựng `DatasetMeta` cho M1. */
export interface M1DatasetMetaOptions {
  readonly repoId: string;
  readonly fps: number;
  /** Camera theo thứ tự cấu hình; rỗng được (dataset chỉ có khớp). */
  readonly cameras: readonly M1Camera[];
}

const VIDEO_NAMES = ['height', 'width', 'channels'];
const CAMERA_NAME = /^[\w-]+$/;

/** Lỗi dataset M1 không đúng quy ước (sai loại robot, sai tên hay thứ tự khớp, sai shape). */
export class M1DatasetError extends Error {
  override readonly name = 'M1DatasetError';
  constructor(
    readonly field: string,
    message: string,
  ) {
    super(message);
  }
}

/**
 * `DatasetMeta` của một phiên ghi M1, như `lerobot-record` dựng cho robot 15 khớp: trùng
 * `lerobotDatasetMeta` của runtime với follower `faibot_m1` (test đối chiếu).
 */
export function m1DatasetMeta(o: M1DatasetMetaOptions): DatasetMeta {
  const seen = new Set<string>();
  for (const c of o.cameras) {
    if (!CAMERA_NAME.test(c.name)) {
      throw new M1DatasetError('cameras', `tên camera không hợp lệ: '${c.name}'`);
    }
    if (seen.has(c.name)) throw new M1DatasetError('cameras', `camera trùng tên: '${c.name}'`);
    seen.add(c.name);
  }
  const vector = (): FeatureDef => ({
    dtype: 'float32',
    shape: [M1_DATASET_NAMES.length],
    names: [...M1_DATASET_NAMES],
  });
  const features: Record<string, FeatureDef> = {
    action: vector(),
    'observation.state': vector(),
  };
  for (const c of o.cameras) {
    features[`observation.images.${c.name}`] = {
      dtype: 'video',
      shape: [c.height, c.width, 3],
      names: [...VIDEO_NAMES],
    };
  }
  return { repoId: o.repoId, robotType: M1_DATASET_ROBOT_TYPE, fps: o.fps, features };
}

/** Phần `info.json` cần để nhận dataset M1 (cũng nhận `DatasetMeta.features`). */
export interface M1InfoLike {
  readonly robot_type: string | null;
  readonly fps: number;
  readonly features: Readonly<
    Record<
      string,
      { readonly dtype: string; readonly shape: readonly number[]; readonly names: unknown }
    >
  >;
}

/** Kết quả nhận dạng dataset M1. */
export interface M1DatasetLayout {
  readonly fps: number;
  /** Camera theo thứ tự khoá trong `info.json`. */
  readonly cameras: readonly M1Camera[];
}

const sameList = (a: unknown, b: readonly string[]): boolean =>
  Array.isArray(a) && a.length === b.length && a.every((x, i) => x === b[i]);

/**
 * Kiểm `info.json` (hoặc `features` của `DatasetMeta`) đúng quy ước dataset M1: `robot_type`, `action` và
 * `observation.state` float32 `[15]` với `names` đúng thứ tự, camera là video `[h, w, 3]`, không cột lạ khác.
 * Sai thì `M1DatasetError` (trường hỏng ở `field`).
 */
export function checkM1Info(info: M1InfoLike): M1DatasetLayout {
  const bad = (field: string, why: string): never => {
    throw new M1DatasetError(field, `dataset M1: ${field} ${why}`);
  };
  if (info.robot_type !== M1_DATASET_ROBOT_TYPE) {
    bad('robot_type', `là ${JSON.stringify(info.robot_type)}, cần '${M1_DATASET_ROBOT_TYPE}'`);
  }
  if (!Number.isSafeInteger(info.fps) || info.fps < 1) bad('fps', `không hợp lệ: ${info.fps}`);
  for (const key of ['action', 'observation.state']) {
    const f = info.features[key];
    if (f === undefined) return bad(key, 'thiếu');
    if (f.dtype !== 'float32') bad(key, `dtype ${f.dtype}, cần float32`);
    if (f.shape.length !== 1 || f.shape[0] !== M1_DATASET_NAMES.length) {
      bad(key, `shape ${JSON.stringify(f.shape)}, cần [${M1_DATASET_NAMES.length}]`);
    }
    if (!sameList(f.names, M1_DATASET_NAMES)) {
      bad(key, `names ${JSON.stringify(f.names)} lệch thứ tự spec.all_joint_names()`);
    }
  }
  const cameras: M1Camera[] = [];
  const defaults = ['timestamp', 'frame_index', 'episode_index', 'index', 'task_index'];
  for (const [key, f] of Object.entries(info.features)) {
    if (key === 'action' || key === 'observation.state' || defaults.includes(key)) continue;
    const prefix = 'observation.images.';
    const name = key.slice(prefix.length);
    if (!key.startsWith(prefix) || !CAMERA_NAME.test(name)) bad(key, 'là cột lạ');
    if (f.dtype !== 'video') bad(key, `dtype ${f.dtype}, cần video`);
    const [height = 0, width = 0, channels = 0] = f.shape;
    if (f.shape.length !== 3 || channels !== 3) bad(key, 'shape phải là [height, width, 3]');
    if (!sameList(f.names, VIDEO_NAMES)) bad(key, "names phải là ['height', 'width', 'channels']");
    cameras.push({ name, width, height });
  }
  return { fps: info.fps, cameras };
}

/** Nhận `DatasetMeta` (trước khi ghi): như `checkM1Info` trên `robotType`, `fps`, `features`. */
export function checkM1Meta(meta: DatasetMeta): M1DatasetLayout {
  const features: FeatureSpec = meta.features;
  return checkM1Info({ robot_type: meta.robotType, fps: meta.fps, features });
}
