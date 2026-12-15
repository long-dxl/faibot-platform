// SPDX-License-Identifier: Apache-2.0
// Dataset LeRobot v3.0 của Faibot M1 bản gọn (`faibot_m1_lite`): 2 tay 5+1, đế 3 vận tốc, lift theo mm, 3 camera.
// Quy ước theo `lerobot-record` 0.6.1 (`hw_to_dataset_features` + `combine_feature_dicts(action, observation)`):
// - `robot_type = 'faibot_m1_lite'`, `fps` 30 (hạ cả dataset xuống 15 khi mã hoá 3 luồng không kịp; không fps khác);
// - `action`, `observation.state`: float32, `shape [16]`, cùng 16 tên, cùng thứ tự `M1_LITE_NAMES`
//   (tay trái 6, tay phải 6, `x.vel`, `y.vel`, `theta.vel`, `lift_axis.height_mm`); không có `wrist_yaw`;
// - camera `observation.images.{forward,wrist_left,wrist_right}`: video `[480, 640, 3]`, H.264;
// - thứ tự khoá: `action`, `observation.state`, rồi 3 camera theo thứ tự trên.
// Tên là tập con của AlohaMini2 (bỏ `wrist_yaw`), giữ thứ tự tương đối: không trộn trực tiếp với dữ liệu 18 chiều.
// LeRobot 0.6.1 không có chỗ ghi đơn vị trong `info.json`, nên đơn vị và chuẩn hoá nằm ở `M1_LITE_CHANNELS`.
// Trạm bàn (docs/M1-LITE-lerobot.md mục 1.3): `robot_type = 'faibot_m1_lite_tram_ban'`, `action`/`observation.state`
// 12 chiều = đúng 12 khoá tay đầu, cùng thứ tự; camera, fps, codec như trên. Hai `robot_type` để dataset bàn không
// mang cột đế/lift chết và hai loại không trộn nhầm.
// Cột `lift_axis.height_mm` khi lift khoá (plugin không khai `lift`): hằng 0.0 ở state và action (như plugin Python);
// lift mở mà chưa về gốc thì không ghi. Rủi ro: policy train với lift thật mà chạy khi lift khoá sẽ thấy state lift
// = 0, lệch phân bố lúc train (docs/M1-LITE-lerobot.md mục 5).
// File này không nhập parquet hay dataset-v3 (đường xuất `.` phải nhẹ).
import type {
  DatasetMeta,
  FeatureDef,
  FeatureSpec,
  NormMode,
  VideoCodec,
} from '@faibotic/contracts';

/** `robot_type` trong `info.json` của dataset M1 bản gọn (chế độ di động). */
export const M1_LITE_ROBOT_TYPE = 'faibot_m1_lite';

/** `robot_type` của dataset trạm bàn (12 chiều). */
export const M1_LITE_TRAM_BAN_ROBOT_TYPE = 'faibot_m1_lite_tram_ban';

/** Chế độ robot của dataset. */
export type M1LiteRobotMode = 'tram_ban' | 'di_dong';

/** fps mặc định; `M1_LITE_FPS_FALLBACK` khi mã hoá 3 luồng 640×480 ở 30 fps không kịp (hạ cả dataset). */
export const M1_LITE_FPS = 30;
export const M1_LITE_FPS_FALLBACK = 15;
const ALLOWED_FPS: readonly number[] = [M1_LITE_FPS, M1_LITE_FPS_FALLBACK];

/** `codebase_version` của `info.json` (dataset v3.0). */
export const M1_LITE_CODEBASE_VERSION = 'v3.0';

/** Codec video của camera (WebCodecs, như writer hiện có). */
export const M1_LITE_VIDEO_CODEC: VideoCodec = 'h264';

/** 6 khớp mỗi tay (5 khớp + kẹp), theo thứ tự AlohaMini2 bỏ `wrist_yaw`. */
export const M1_LITE_ARM_JOINTS: readonly string[] = Object.freeze([
  'shoulder_pan',
  'shoulder_lift',
  'elbow_flex',
  'wrist_flex',
  'wrist_roll',
  'gripper',
]);

/** Đơn vị một cột: độ; phần trăm độ mở kẹp (0 đóng, 100 mở); m/s; độ/s; mm từ gốc lift. */
export type M1LiteUnit = 'deg' | 'percent_open' | 'm/s' | 'deg/s' | 'mm';

/** Một cột của `action`/`observation.state`. */
export interface M1LiteChannel {
  /** Tên trong `names` (kèm hậu tố `.pos`, `.vel`, `.height_mm`). */
  readonly name: string;
  readonly unit: M1LiteUnit;
  /** `MotorNormMode` của LeRobot cho khớp tay; đế và lift không qua bảng quy đổi (`null`). */
  readonly norm: NormMode | null;
  /** `position`: vị trí đọc / goal đã kẹp; `velocity`: vận tốc thân xe; `height`: độ cao lift. */
  readonly command: 'position' | 'velocity' | 'height';
}

const arm = (side: 'left' | 'right'): M1LiteChannel[] =>
  M1_LITE_ARM_JOINTS.map((j) =>
    j === 'gripper'
      ? {
          name: `arm_${side}_${j}.pos`,
          unit: 'percent_open',
          norm: 'range_0_100',
          command: 'position',
        }
      : { name: `arm_${side}_${j}.pos`, unit: 'deg', norm: 'degrees', command: 'position' },
  );

/** 16 cột theo đúng thứ tự dataset: tay trái, tay phải, đế (x, y, theta), lift. */
export const M1_LITE_CHANNELS: readonly M1LiteChannel[] = Object.freeze(
  [
    ...arm('left'),
    ...arm('right'),
    // x tiến là dương; y sang trái là dương; theta ngược chiều kim đồng hồ nhìn từ trên là dương (quy ước LeKiwi).
    { name: 'x.vel', unit: 'm/s', norm: null, command: 'velocity' },
    { name: 'y.vel', unit: 'm/s', norm: null, command: 'velocity' },
    { name: 'theta.vel', unit: 'deg/s', norm: null, command: 'velocity' },
    // Lift khoá: hằng 0.0 (state và action), như plugin Python.
    { name: 'lift_axis.height_mm', unit: 'mm', norm: null, command: 'height' },
  ].map((c) => Object.freeze(c as M1LiteChannel)),
);

/** `names` của `action` và `observation.state` (16 tên). */
export const M1_LITE_NAMES: readonly string[] = Object.freeze(M1_LITE_CHANNELS.map((c) => c.name));

/** 12 cột của trạm bàn: 12 cột tay đầu của `M1_LITE_CHANNELS`, cùng thứ tự. */
export const M1_LITE_TRAM_BAN_CHANNELS: readonly M1LiteChannel[] = Object.freeze(
  M1_LITE_CHANNELS.slice(0, 12),
);

/** `names` của trạm bàn (12 tên). */
export const M1_LITE_TRAM_BAN_NAMES: readonly string[] = Object.freeze(
  M1_LITE_TRAM_BAN_CHANNELS.map((c) => c.name),
);

/** `robot_type` theo chế độ. */
export function m1LiteRobotTypeOf(mode: M1LiteRobotMode): string {
  return mode === 'tram_ban' ? M1_LITE_TRAM_BAN_ROBOT_TYPE : M1_LITE_ROBOT_TYPE;
}

/** Chế độ theo `robot_type`; loại khác: `null`. */
export function m1LiteModeOf(robotType: unknown): M1LiteRobotMode | null {
  return robotType === M1_LITE_TRAM_BAN_ROBOT_TYPE
    ? 'tram_ban'
    : robotType === M1_LITE_ROBOT_TYPE
      ? 'di_dong'
      : null;
}

/** `names` theo chế độ. */
export function m1LiteNamesOf(mode: M1LiteRobotMode): readonly string[] {
  return mode === 'tram_ban' ? M1_LITE_TRAM_BAN_NAMES : M1_LITE_NAMES;
}

/** Một camera của dataset M1 bản gọn. */
export interface M1LiteCamera {
  readonly name: string;
  readonly width: number;
  readonly height: number;
}

/** 3 camera theo thứ tự cấu hình (thứ tự khoá trong `info.json`). */
export const M1_LITE_CAMERAS: readonly M1LiteCamera[] = Object.freeze(
  ['forward', 'wrist_left', 'wrist_right'].map((name) =>
    Object.freeze({ name, width: 640, height: 480 }),
  ),
);

/** Tham số dựng `DatasetMeta`. */
export interface M1LiteDatasetMetaOptions {
  readonly repoId: string;
  /** 30 (mặc định) hoặc 15. */
  readonly fps?: number;
  /** Chế độ robot; mặc định `di_dong` (16 chiều). */
  readonly mode?: M1LiteRobotMode;
}

/** Lỗi dataset M1 bản gọn không đúng quy ước; `field` là trường hỏng. */
export class M1LiteDatasetError extends Error {
  override readonly name = 'M1LiteDatasetError';
  constructor(
    readonly field: string,
    message: string,
  ) {
    super(message);
  }
}

const VIDEO_NAMES: readonly string[] = ['height', 'width', 'channels'];
const VECTORS = ['action', 'observation.state'] as const;
const IMAGES = 'observation.images.';
/** `DEFAULT_FEATURES` của LeRobot 0.6.1 (writer thêm vào `info.json` sau đặc trưng của robot). */
const DEFAULTS: Readonly<Record<string, string>> = {
  timestamp: 'float32',
  frame_index: 'int64',
  episode_index: 'int64',
  index: 'int64',
  task_index: 'int64',
};

/** Chuỗi an toàn để đưa vào câu lỗi: không ném với bigint, vòng, hay object có `toString` hỏng. */
function show(v: unknown): string {
  try {
    return JSON.stringify(v, (_k, x: unknown) => (typeof x === 'bigint' ? `${x}n` : x)) ?? typeof v;
  } catch {
    return typeof v;
  }
}

const isRec = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const failAs = (field: string, why: string, robotType: string): never => {
  throw new M1LiteDatasetError(field, `dataset ${robotType}: ${field} ${why}`);
};
const fail = (field: string, why: string, robotType: string = M1_LITE_ROBOT_TYPE): never => {
  throw new M1LiteDatasetError(field, `dataset ${robotType}: ${field} ${why}`);
};

function checkFps(fps: unknown, robotType: string = M1_LITE_ROBOT_TYPE): number {
  if (typeof fps !== 'number' || !ALLOWED_FPS.includes(fps)) {
    failAs('fps', `là ${show(fps)}, cần ${ALLOWED_FPS.join(' hoặc ')}`, robotType);
  }
  return fps as number;
}

/**
 * `DatasetMeta` của một phiên ghi M1 bản gọn, như `lerobot-record` 0.6.1 dựng từ `action_features` (16 float;
 * trạm bàn 12) và `observation_features` (cùng số float + 3 camera `(480, 640, 3)`) với `use_videos=True`.
 */
export function m1LiteDatasetMeta(o: M1LiteDatasetMetaOptions): DatasetMeta {
  const fps = checkFps(o.fps ?? M1_LITE_FPS);
  const mode = o.mode ?? 'di_dong';
  if (mode !== 'di_dong' && mode !== 'tram_ban')
    fail('mode', `là ${show(mode)}, cần tram_ban hoặc di_dong`);
  const names = m1LiteNamesOf(mode);
  const vector = (): FeatureDef => ({
    dtype: 'float32',
    shape: [names.length],
    names: [...names],
  });
  const features: Record<string, FeatureDef> = {
    action: vector(),
    'observation.state': vector(),
  };
  for (const c of M1_LITE_CAMERAS) {
    features[`${IMAGES}${c.name}`] = {
      dtype: 'video',
      shape: [c.height, c.width, 3],
      names: [...VIDEO_NAMES],
    };
  }
  return {
    repoId: o.repoId,
    robotType: m1LiteRobotTypeOf(mode),
    fps,
    features,
    video: { codec: M1_LITE_VIDEO_CODEC },
  };
}

/** Phần `info.json` cần để nhận dataset (cũng nhận `DatasetMeta.features`). */
export interface M1LiteInfoLike {
  readonly codebase_version?: string;
  readonly robot_type: string | null;
  readonly fps: number;
  readonly features: Readonly<
    Record<
      string,
      {
        readonly dtype: string;
        readonly shape: readonly number[];
        readonly names: unknown;
        readonly info?: Readonly<Record<string, unknown>>;
      }
    >
  >;
}

/** Kết quả nhận dạng dataset M1 bản gọn. */
export interface M1LiteDatasetLayout {
  /** Chế độ theo `robot_type`. */
  readonly mode: M1LiteRobotMode;
  /** `names` của `action`/`observation.state` (16 hay 12). */
  readonly names: readonly string[];
  readonly fps: number;
  /** Camera theo thứ tự khoá trong `info.json` (luôn là `M1_LITE_CAMERAS`). */
  readonly cameras: readonly M1LiteCamera[];
}

const sameList = (a: unknown, b: readonly unknown[]): boolean =>
  Array.isArray(a) && a.length === b.length && a.every((x, i) => x === b[i]);

/**
 * Kiểm `info.json` (hoặc `features` của `DatasetMeta`) đúng quy ước: `robot_type` (`faibot_m1_lite` hay
 * `faibot_m1_lite_tram_ban`; có `mode` thì phải đúng chế độ đó), `fps` (30 hoặc 15), `codebase_version` (nếu có),
 * `action`/`observation.state` float32 `[16]` (trạm bàn `[12]`) với `names` đúng tên và thứ tự,
 * đủ 3 camera đúng tên, thứ tự, video `[480, 640, 3]`, khối `info` của camera (nếu có) khớp fps và cỡ ảnh,
 * không có cột lạ; 5 cột mặc định (nếu có) đúng dtype. Sai thì `M1LiteDatasetError` (trường hỏng ở `field`).
 * Không kiểm codec: dataset đã chuyển sang AV1 (`faibotic_compat.transcode`) vẫn hợp lệ.
 */
export function checkM1LiteInfo(info: M1LiteInfoLike, mode?: M1LiteRobotMode): M1LiteDatasetLayout {
  // `info.json` là dữ liệu ngoài: sai dạng thì báo bằng M1LiteDatasetError, không để TypeError lọt ra.
  if (!isRec(info)) failAs('info', 'không phải object', M1_LITE_ROBOT_TYPE);
  if (!isRec(info.features)) failAs('features', 'không phải object', M1_LITE_ROBOT_TYPE);
  for (const [key, f] of Object.entries(info.features)) {
    if (!isRec(f)) failAs(key, 'không phải object', M1_LITE_ROBOT_TYPE);
    if (f['dtype'] !== undefined && typeof f['dtype'] !== 'string') {
      failAs(key, 'có dtype không phải chuỗi', M1_LITE_ROBOT_TYPE);
    }
    if (f['info'] !== undefined && !isRec(f['info'])) {
      failAs(key, 'có info không phải object', M1_LITE_ROBOT_TYPE);
    }
  }
  const got = m1LiteModeOf(info.robot_type);
  if (got === null || (mode !== undefined && got !== mode)) {
    const want =
      mode === undefined
        ? `'${M1_LITE_ROBOT_TYPE}' hoặc '${M1_LITE_TRAM_BAN_ROBOT_TYPE}'`
        : `'${m1LiteRobotTypeOf(mode)}'`;
    failAs('robot_type', `là ${show(info.robot_type)}, cần ${want}`, M1_LITE_ROBOT_TYPE);
  }
  const m = got as M1LiteRobotMode;
  const names = m1LiteNamesOf(m);
  const rt = m1LiteRobotTypeOf(m);
  const fail = (field: string, why: string): never => failAs(field, why, rt);
  const fps = checkFps(info.fps, rt);
  if (info.codebase_version !== undefined && info.codebase_version !== M1_LITE_CODEBASE_VERSION) {
    fail(
      'codebase_version',
      `là ${show(info.codebase_version)}, cần '${M1_LITE_CODEBASE_VERSION}'`,
    );
  }
  const want = [...VECTORS, ...M1_LITE_CAMERAS.map((c) => `${IMAGES}${c.name}`)];
  const own: string[] = [];
  for (const [key, f] of Object.entries(info.features)) {
    const dtype = DEFAULTS[key];
    if (dtype === undefined) {
      if (!want.includes(key)) fail(key, 'là cột lạ');
      own.push(key);
      continue;
    }
    if (f.dtype !== dtype || !sameList(f.shape, [1])) {
      fail(key, `là ${show(f.dtype)} ${show(f.shape)}, cần ${dtype} [1]`);
    }
  }
  for (const key of want) {
    if (info.features[key] === undefined) fail(key, 'thiếu');
  }
  if (!sameList(own, want)) {
    fail('features', `sai thứ tự khoá: ${own.join(', ')}; cần ${want.join(', ')}`);
  }
  for (const key of VECTORS) {
    const f = info.features[key];
    if (f === undefined) continue;
    if (f.dtype !== 'float32') fail(key, `dtype ${show(f.dtype)}, cần float32`);
    if (!sameList(f.shape, [names.length])) {
      fail(key, `shape ${show(f.shape)}, cần [${names.length}]`);
    }
    if (!sameList(f.names, names)) {
      fail(key, `names ${show(f.names)} lệch ${names.length} tên theo thứ tự quy ước`);
    }
  }
  for (const c of M1_LITE_CAMERAS) {
    const key = `${IMAGES}${c.name}`;
    const f = info.features[key];
    if (f === undefined) continue;
    if (f.dtype !== 'video') fail(key, `dtype ${show(f.dtype)}, cần video`);
    if (!sameList(f.shape, [c.height, c.width, 3])) {
      fail(key, `shape ${show(f.shape)}, cần [${c.height}, ${c.width}, 3]`);
    }
    if (!sameList(f.names, VIDEO_NAMES)) fail(key, "names phải là ['height', 'width', 'channels']");
    const vi = f.info;
    if (vi === undefined) continue;
    const expect: [string, unknown][] = [
      ['video.height', c.height],
      ['video.width', c.width],
      ['video.fps', fps],
      ['video.channels', 3],
      ['is_depth_map', false],
    ];
    for (const [k, v] of expect) {
      if (k in vi && vi[k] !== v) fail(key, `info.${k} là ${show(vi[k])}, cần ${show(v)}`);
    }
  }
  return { mode: m, names, fps, cameras: M1_LITE_CAMERAS };
}

/** Nhận `DatasetMeta` trước khi ghi: như `checkM1LiteInfo`, thêm codec video phải là H.264. */
export function checkM1LiteMeta(meta: DatasetMeta): M1LiteDatasetLayout {
  const features: FeatureSpec = meta.features;
  const layout = checkM1LiteInfo({ robot_type: meta.robotType, fps: meta.fps, features });
  const codec = meta.video?.codec;
  if (codec !== undefined && codec !== M1_LITE_VIDEO_CODEC) {
    fail('video.codec', `là '${codec}', cần '${M1_LITE_VIDEO_CODEC}'`);
  }
  return layout;
}
