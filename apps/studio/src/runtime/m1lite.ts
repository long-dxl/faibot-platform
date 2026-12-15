// SPDX-License-Identifier: Apache-2.0
// Faibot M1 bản gọn (`faibot_m1_lite`) phía Platform: chế độ teleop theo cấu hình (không leader; một leader trái, phải,
// đối xứng; hai leader), bảng ghép dựng từ mô tả tay của plugin (`describeArm`, không gắn cứng tên khớp hay servo),
// phím jog, cấu hình nguồn lệnh, câu lý do đế khoá và lift. Tên khớp, số chiều và camera theo
// docs/M1-LITE-lerobot.md mục 1.2.
import {
  DEFAULT_MOTION_KEYMAP,
  type ArmDescription,
  type JogBinding,
  type JointMap,
  type JointMapRule,
  type JointSpec,
  type MotionConfig,
  type MotionKeymap,
  type MotionStatus,
} from '@faibotic/contracts';
import { MOTORS } from './motors.ts';

export const M1_LITE_TYPE = 'faibot_m1_lite';

/** Loại plugin bản gọn ở chế độ trạm bàn (docs mục 1.3): 12 khớp tay, không đế, không lift. */
export const M1_LITE_TRAM_BAN_TYPE = 'faibot_m1_lite_tram_ban';

/** Có phải follower bản gọn (cả hai chế độ). */
export function isM1Lite(type: string | undefined): boolean {
  return type === M1_LITE_TYPE || type === M1_LITE_TRAM_BAN_TYPE;
}

/** Cấu hình robot của bản gọn: trạm bàn hay robot di động (khác chế độ teleop `M1LiteMode`). */
export const M1_LITE_STATIONS = ['tram_ban', 'di_dong'] as const;
export type M1LiteStation = (typeof M1_LITE_STATIONS)[number];

export const M1_LITE_STATION_LABEL: Readonly<Record<M1LiteStation, string>> = {
  tram_ban: 'Trạm bàn',
  di_dong: 'Robot di động',
};

export const M1_LITE_STATION_HINT: Readonly<Record<M1LiteStation, string>> = {
  tram_ban: 'Hai tay và camera đặt trên bàn, không đế, không lift; dataset 12 chiều',
  di_dong: 'Trạm lắp lên đế 3 bánh và lift; dataset 16 chiều',
};

/** Loại plugin gửi trong `connect` theo cấu hình robot. */
export function liteTypeOf(station: M1LiteStation): string {
  return station === 'tram_ban' ? M1_LITE_TRAM_BAN_TYPE : M1_LITE_TYPE;
}

/** Cấu hình robot theo loại plugin; loại khác bản gọn: `null`. */
export function stationOf(type: string | undefined): M1LiteStation | null {
  return type === M1_LITE_TRAM_BAN_TYPE ? 'tram_ban' : type === M1_LITE_TYPE ? 'di_dong' : null;
}

/** Ba camera của bản gọn (mục 1, feature `observation.images.<tên>`). */
export const M1_LITE_CAMERAS = ['forward', 'wrist_left', 'wrist_right'] as const;

/** Camera của bộ bản gọn còn thiếu so với danh sách camera đang có, theo thứ tự chuẩn. */
export function liteMissingCameras(have: readonly string[]): string[] {
  return M1_LITE_CAMERAS.filter((c) => !have.includes(c));
}

/** Chế độ teleop: không leader (bộ cơ bản), một leader SO-101, hai leader (gói nâng cấp). */
export const M1_LITE_MODES = ['keys', 'left', 'right', 'mirror', 'dual'] as const;
export type M1LiteMode = (typeof M1_LITE_MODES)[number];

export const M1_LITE_MODE_LABEL: Readonly<Record<M1LiteMode, string>> = {
  keys: 'Không leader',
  left: 'Leader lái tay trái',
  right: 'Leader lái tay phải',
  mirror: 'Leader lái hai tay đối xứng',
  dual: 'Hai leader',
};

/** Chế độ cần bao nhiêu leader. */
export function leadersNeeded(mode: M1LiteMode): 0 | 1 | 2 {
  return mode === 'keys' ? 0 : mode === 'dual' ? 2 : 1;
}

/** Khoá đầy đủ của khớp trong state và action. */
export function keyOf(j: Pick<JointSpec, 'name' | 'key'>): string {
  return j.key ?? `${j.name}.pos`;
}

/** Khớp của một tay theo mô tả: `arm_<bên>_<khớp>`; khớp khác trả `null`. */
export function armSideOf(name: string): { side: 'left' | 'right'; joint: string } | null {
  const m = /^arm_(left|right)_(.+)$/.exec(name);
  return m ? { side: m[1] as 'left' | 'right', joint: m[2]! } : null;
}

/** Các phần của robot theo mô tả. */
export interface M1LiteParts {
  readonly left: readonly JointSpec[];
  readonly right: readonly JointSpec[];
  /** Trục vận tốc thân đế (khớp `command: 'velocity'`). */
  readonly base: readonly JointSpec[];
  /** Khớp lift (khoá `.height_mm`); không có: `null`. */
  readonly lift: JointSpec | null;
}

export function partsOf(desc: Pick<ArmDescription, 'joints'>): M1LiteParts {
  const arm = (side: 'left' | 'right') =>
    desc.joints.filter(
      (j) =>
        j.command !== 'velocity' && keyOf(j).endsWith('.pos') && armSideOf(j.name)?.side === side,
    );
  return {
    left: arm('left'),
    right: arm('right'),
    base: desc.joints.filter((j) => j.command === 'velocity'),
    lift: desc.joints.find((j) => keyOf(j).endsWith('.height_mm')) ?? null,
  };
}

/** Khớp đổi dấu ở tay phải khi chạy đối xứng (mục 1.2: `shoulder_pan`, `wrist_roll`). */
const MIRRORED: ReadonlySet<string> = new Set(['shoulder_pan', 'wrist_roll']);

function armRules(
  joints: readonly JointSpec[],
  mirror: boolean,
  leaderArm?: 'second',
): JointMapRule[] {
  return joints.flatMap((j) => {
    const sub = armSideOf(j.name)?.joint;
    if (sub === undefined || !(MOTORS as readonly string[]).includes(sub) || j.locked === true)
      return [];
    return [
      {
        leader: sub,
        follower: j.name,
        scale: mirror && MIRRORED.has(sub) ? -1 : 1,
        offset: 0,
        ...(leaderArm ? { leaderArm } : {}),
      },
    ];
  });
}

/**
 * Bảng ghép theo chế độ. Khớp tay có leader đi vào `rules` (hệ số 1, lệch 0: thiết kế ban đầu, chỉnh khi thử trên
 * phần cứng; HAL vẫn kẹp giới hạn mềm). Không leader: mọi khớp tay vào `motion` (jog). Đế vào `motion` chỉ khi plugin
 * khai `base`, lift chỉ khi khai `lift`; khớp khoá không bao giờ vào `motion`. Tay không được lái giữ yên.
 */
export function m1LiteMap(desc: ArmDescription, mode: M1LiteMode): JointMap {
  const p = partsOf(desc);
  const rules =
    mode === 'left'
      ? armRules(p.left, false)
      : mode === 'right'
        ? armRules(p.right, false)
        : mode === 'mirror'
          ? [...armRules(p.left, false), ...armRules(p.right, true)]
          : mode === 'dual'
            ? [...armRules(p.left, false), ...armRules(p.right, false, 'second')]
            : [];
  const jog = mode === 'keys' ? [...p.left, ...p.right].filter((j) => j.locked !== true) : [];
  const motion = [
    ...jog.map((j) => j.name),
    ...(desc.capabilities.base ? p.base.map((j) => j.name) : []),
    ...(desc.capabilities.lift && p.lift && p.lift.locked !== true ? [p.lift.name] : []),
  ];
  return { leaderType: 'so101_leader', followerType: desc.type, rules, motion };
}

/** Cặp phím jog theo thứ tự khớp của một tay (giảm, tăng). Không trùng bảng phím LeKiwi, không có `q`. */
export const JOG_KEYS: readonly (readonly [string, string])[] = [
  ['1', '2'],
  ['3', '4'],
  ['5', '6'],
  ['7', '8'],
  ['9', '0'],
  ['-', '='],
];

/** Phím jog cho tay đang chọn, theo thứ tự khớp của plugin. */
export function jogBindings(desc: ArmDescription, side: 'left' | 'right'): JogBinding[] {
  const joints = partsOf(desc)[side].filter((j) => j.locked !== true);
  return joints.slice(0, JOG_KEYS.length).flatMap((j, i) => {
    const [down, up] = JOG_KEYS[i]!;
    return [
      { key: down, joint: keyOf(j), direction: -1 as const },
      { key: up, joint: keyOf(j), direction: 1 as const },
    ];
  });
}

/** Tốc độ jog mặc định (độ/s hoặc %/s), luôn bị bước tối đa mỗi tick chặn trên. */
export const JOG_UNITS_PER_S = 30;

/** Cấu hình nguồn lệnh: bảng phím LeKiwi, 3 mức tốc độ đề xuất, lift 150 mm/s, gửi lại 50 ms; jog khi không leader. */
export function m1LiteMotionConfig(
  desc: ArmDescription,
  mode: M1LiteMode,
  side: 'left' | 'right',
): MotionConfig {
  return {
    keymap: DEFAULT_MOTION_KEYMAP,
    speedLevels: [
      { linearMps: 0.1, angularDps: 30 },
      { linearMps: 0.2, angularDps: 60 },
      { linearMps: 0.3, angularDps: 90 },
    ],
    liftMmPerS: 150,
    resendMs: 50,
    ...(mode === 'keys' ? { jog: jogBindings(desc, side), jogUnitsPerS: JOG_UNITS_PER_S } : {}),
  };
}

/** Một dòng bảng phím hiện trên màn. */
export interface KeymapRow {
  readonly action: string;
  readonly keys: string;
  readonly pad: string;
}

const k = (s: string) => s.toUpperCase();

/** Bảng phím đế (chỉ hiện khi đế đã mở). */
export function baseKeyRows(m: MotionKeymap = DEFAULT_MOTION_KEYMAP): KeymapRow[] {
  return [
    { action: 'Tiến / lùi', keys: `${k(m.forward)} / ${k(m.backward)}`, pad: 'Cần trái dọc' },
    { action: 'Sang trái / phải', keys: `${k(m.left)} / ${k(m.right)}`, pad: 'Cần trái ngang' },
    {
      action: 'Quay trái / phải',
      keys: `${k(m.rotateLeft)} / ${k(m.rotateRight)}`,
      pad: 'Cần phải ngang',
    },
    {
      action: 'Tăng / giảm mức tốc độ',
      keys: `${k(m.speedUp)} / ${k(m.speedDown)}`,
      pad: 'D-pad lên / xuống',
    },
  ];
}

export function liftKeyRow(m: MotionKeymap = DEFAULT_MOTION_KEYMAP): KeymapRow {
  return {
    action: 'Nâng / hạ lift',
    keys: `${k(m.liftUp)} / ${k(m.liftDown)}`,
    pad: 'D-pad trái / phải',
  };
}

/** Câu giải thích đế khoá theo lý do runtime báo. */
export const BASE_LOCK_TEXT: Readonly<Record<Exclude<MotionStatus['baseLocked'], false>, string>> =
  {
    no_base:
      'Robot chưa khai trần tốc độ và gia tốc của đế theo độ cao lift (số do nhóm robot cấp sau khi tính chống lật). Chưa có số này thì đế luôn đứng yên, Platform không có nút mở.',
    estop_release:
      'Đế tạm khoá sau dừng khẩn hoặc mất lệnh: thả hết phím và nút deadman rồi bấm lại.',
    policy: 'Đế khoá khi policy đang chạy: policy không lái đế.',
    lift_height:
      'Chưa đọc được độ cao lift, hoặc lift cao hơn mức được phép lái đế. Hạ lift xuống rồi thử lại.',
    lift_not_homed:
      'Lift chưa về gốc nên chưa biết độ cao, chưa chọn được trần tốc độ đế. Bấm Về gốc lift trước.',
    conflict: 'Bàn phím và gamepad đang cùng lái đế: đế dừng. Thả một nguồn ra.',
    watchdog:
      'Mất lệnh lái quá hạn (tab mất tiêu điểm hoặc máy bận): đế đã phanh về 0. Bấm lại phím để lái tiếp.',
  };

export const LIFT_TEXT: Readonly<Record<MotionStatus['lift'], string>> = {
  none: 'Robot không có lift.',
  locked: 'Lift khoá: robot chưa khai giới hạn lift.',
  not_homed: 'Lift chưa về gốc. Bấm Về gốc lift trước khi nâng, hạ hay ghi dữ liệu.',
  homing: 'Lift đang về gốc…',
  ready: 'Lift đã về gốc, nâng hạ được.',
};

/** Ghi dữ liệu bị chặn khi lift mở mà chưa về gốc (runtime cũng chặn); `null` khi ghi được, kể cả lift khoá. */
export function recordBlockedByLift(lift: MotionStatus['lift'] | undefined): string | null {
  if (lift === 'not_homed' || lift === 'homing') {
    return 'Lift chưa về gốc nên chưa ghi được: độ cao lift trong dataset sẽ sai. Về gốc lift ở màn Teleop hoặc ngay dưới đây rồi ghi.';
  }
  // Lift khoá (mặc định) vẫn ghi: cột lift_axis.height_mm là hằng 0.0, giống runtime và plugin Python.
  return null;
}

/**
 * Góc gửi trong `twinSetJoints` (người đẩy tay robot ảo) từ góc theo độ trên thanh trượt: bản gọn ảo nhận độ như state
 * của plugin (`VirtualM1Lite.setJoints`); tay khác (SO-101, Faibot M1) nhận radian.
 */
export function twinJoints(
  type: string | undefined,
  deg: Readonly<Record<string, number>>,
): Record<string, number> {
  const lite = isM1Lite(type);
  return Object.fromEntries(
    Object.entries(deg).map(([k, v]) => [k, lite ? v : (v * Math.PI) / 180]),
  );
}

/** Câu giải thích dataset bản gọn ở màn Ghi (robot di động). */
export const M1_LITE_RECORD_NOTE =
  'Dataset Faibot M1 bản gọn (robot_type faibot_m1_lite) luôn ghi đủ 16 chiều (2 tay 5+1, 3 vận tốc đế, độ cao lift) và 3 camera forward, wrist_left, wrist_right. Đế khoá thì vận tốc đế ghi 0.';

/** Câu giải thích dataset trạm bàn ở màn Ghi. */
export const M1_LITE_TRAM_BAN_RECORD_NOTE =
  'Dataset trạm bàn (robot_type faibot_m1_lite_tram_ban) ghi 12 chiều (2 tay 5+1, không có đế và lift) và 3 camera forward, wrist_left, wrist_right. Không trộn được với dataset robot di động 16 chiều.';

/** Câu dataset ở màn Ghi theo loại follower bản gọn. */
export function liteRecordNote(type: string | undefined): string {
  return stationOf(type) === 'tram_ban' ? M1_LITE_TRAM_BAN_RECORD_NOTE : M1_LITE_RECORD_NOTE;
}
