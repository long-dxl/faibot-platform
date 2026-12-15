// SPDX-License-Identifier: Apache-2.0
// Dựng `DatasetMeta` cho phiên ghi như `lerobot-record` của LeRobot 0.6.1 (đối chiếu `~/lerobot-env`, 21/11/2026):
// - `dataset_features = combine_feature_dicts(action, observation)` (`scripts/lerobot_record.py`), nên thứ tự
//   khoá là `action`, `observation.state`, rồi `observation.images.<camera>`;
// - `hw_to_dataset_features` (`utils/feature_utils.py`): khớp → `float32`, `shape [n]`, `names` theo thứ tự
//   `<motor>.pos` của robot; camera → `video`, `shape [height, width, 3]`, `names ['height','width','channels']`;
// - `robot_type = robot.name`: SO-100/SO-101 follower đều là lớp `SOFollower` với `name = "so_follower"`.
// Faibot M1 (`faibot_m1`): dùng đúng `v0_6_1.m1DatasetMeta` của lerobot-compat (13 khớp theo `spec.all_joint_names()`,
// `robot_type = 'faibot_m1'`), sau khi kiểm khớp của plugin trùng thứ tự đó; lệch thì ném, không ghi dataset sai tên.
// Faibot M1 bản gọn (`faibot_m1_lite`): 16 tên lấy từ khoá đầy đủ của khớp (`JointSpec.key`: `.pos`, `.vel`,
// `.height_mm`), kiểm trùng đúng thứ tự `M1_LITE_FEATURES` của HAL; lệch thì ném. Rồi `M1_LITE_META_HOOK` kiểm meta
// của phiên bằng `v0_6_1.checkM1LiteMeta` (tên, đơn vị, fps 30/15, đúng 3 camera 640×480; lệch thì ném, không ghi
// dataset sai quy ước) và trả `v0_6_1.m1LiteDatasetMeta` (thêm codec video của quy ước dataset bản gọn).
// Trạm bàn (`faibot_m1_lite_tram_ban`, tài liệu bản gọn mục 1.3): như trên với 12 tên tay `M1_LITE_TRAM_BAN_FEATURES`
// và meta `mode: 'tram_ban'` (robot_type trạm bàn, 12 chiều).
import type { CameraConfig, DatasetMeta, FeatureSpec } from '@faibotic/contracts';
import { M1_LITE_TRAM_BAN_ROBOT_TYPE, m1LiteFeaturesOf, type M1LiteMode } from '@faibotic/hal';
import { v0_6_1 } from '@faibotic/lerobot-compat';
import { jointKeyOf } from '../device.ts';
import { failure } from '../errors.ts';
import type { DatasetMetaBuilder } from '../types.ts';

/** `robot_type` của Faibot M1 bản gọn (trùng `ArmPlugin.type`, tài liệu bản gọn mục 1). */
export const M1_LITE_ROBOT_TYPE = 'faibot_m1_lite';

/** Chế độ theo loại plugin bản gọn; loại khác `null`. */
const liteModeOf = (type: string): M1LiteMode | null =>
  type === M1_LITE_TRAM_BAN_ROBOT_TYPE
    ? 'tram_ban'
    : type === M1_LITE_ROBOT_TYPE
      ? 'di_dong'
      : null;

/**
 * Meta dataset bản gọn: vector `action`/`observation.state`, `robot_type`, codec video lấy từ
 * `v0_6_1.m1LiteDatasetMeta` (fps ngoài 30/15: ném `M1LiteDatasetError`); camera giữ theo phiên. Phiên có đủ bộ camera
 * quy ước thì kiểm cả meta bằng `v0_6_1.checkM1LiteMeta` (lệch kích thước: ném). Phiên ít camera hơn (robot ảo, chưa
 * cắm đủ) vẫn ghi được; dataset như vậy không đạt quy ước 3 camera và `checkM1LiteMeta` lúc nạp sẽ báo.
 */
export const M1_LITE_META_HOOK = (
  generic: DatasetMeta,
  mode: M1LiteMode = 'di_dong',
): DatasetMeta => {
  const canon = v0_6_1.m1LiteDatasetMeta({ repoId: generic.repoId, fps: generic.fps, mode });
  const features: Record<string, FeatureSpec[string]> = {};
  for (const [k, v] of Object.entries(canon.features)) {
    if (!k.startsWith(IMAGES)) features[k] = v;
  }
  for (const [k, v] of Object.entries(generic.features)) {
    if (k.startsWith(IMAGES)) features[k] = v;
  }
  const meta: DatasetMeta = { ...canon, features };
  const want = v0_6_1.M1_LITE_CAMERAS.map((c) => `${IMAGES}${c.name}`);
  const have = Object.keys(features).filter((k) => k.startsWith(IMAGES));
  if (have.length === want.length && want.every((k) => have.includes(k))) {
    // Camera quy ước sai kích thước: lỗi có mã và chi tiết để Studio báo đúng camera, đúng cỡ cần (không để
    // `M1LiteDatasetError` không mã thành `runtime.internal`).
    for (const c of v0_6_1.M1_LITE_CAMERAS) {
      const shape = features[`${IMAGES}${c.name}`]?.shape ?? [];
      const [h, w] = [Number(shape[0]), Number(shape[1])];
      if (h !== c.height || w !== c.width) {
        throw failure(
          'runtime.invalid_argument',
          `camera ${c.name} ${w}×${h}, dataset bản gọn cần ${c.width}×${c.height}`,
          {
            field: 'camera',
            reason: 'm1_lite_camera_size',
            camera: c.name,
            width: w,
            height: h,
            wantWidth: c.width,
            wantHeight: c.height,
          },
        );
      }
    }
    v0_6_1.checkM1LiteMeta(meta);
  }
  return meta;
};

const IMAGES = 'observation.images.';

/** `robot.name` của LeRobot 0.6.1 theo loại plugin; loại chưa có trong bảng thì dùng chính tên loại. */
export const LEROBOT_ROBOT_TYPE: Readonly<Record<string, string>> = {
  so101_follower: 'so_follower',
  so100_follower: 'so_follower',
};

/** Đặc trưng của một camera như `hw_to_dataset_features(..., use_video=True)`. */
function cameraFeature(c: CameraConfig) {
  return {
    dtype: 'video' as const,
    shape: [c.height, c.width, 3],
    names: ['height', 'width', 'channels'],
  };
}

/** `DatasetMeta` theo `lerobot-record` cho follower và các camera. */
export const lerobotDatasetMeta: DatasetMetaBuilder = ({ repoId, fps, follower, cameras }) => {
  if (follower.type === v0_6_1.M1_DATASET_ROBOT_TYPE) {
    const joints = follower.joints.map((j) => j.name);
    const want = v0_6_1.M1_DATASET_JOINTS;
    if (joints.length !== want.length || joints.some((j, i) => j !== want[i])) {
      throw new Error(
        `khớp của ${follower.type} (${joints.join(', ')}) lệch thứ tự dataset M1 (${want.join(', ')})`,
      );
    }
    return v0_6_1.m1DatasetMeta({
      repoId,
      fps,
      cameras: cameras.map((c) => ({ name: c.name, width: c.width, height: c.height })),
    });
  }
  const names = follower.joints.map(jointKeyOf);
  const liteMode = liteModeOf(follower.type);
  if (liteMode !== null) {
    const want = m1LiteFeaturesOf(liteMode);
    if (names.length !== want.length || names.some((n, i) => n !== want[i])) {
      throw new Error(
        `khớp của ${follower.type} (${names.join(', ')}) lệch thứ tự dataset bản gọn (${want.join(', ')})`,
      );
    }
  }
  const features: Record<string, FeatureSpec[string]> = {
    action: { dtype: 'float32', shape: [names.length], names },
    'observation.state': { dtype: 'float32', shape: [names.length], names },
  };
  for (const c of cameras) features[`observation.images.${c.name}`] = cameraFeature(c);
  const meta: DatasetMeta = {
    repoId,
    robotType: LEROBOT_ROBOT_TYPE[follower.type] ?? follower.type,
    fps,
    features,
  };
  return liteMode !== null ? M1_LITE_META_HOOK(meta, liteMode) : meta;
};
