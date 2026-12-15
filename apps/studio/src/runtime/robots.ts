// SPDX-License-Identifier: Apache-2.0
// Loại robot của follower và bảng servo dựng từ mô tả tay của runtime (C5 `describeArm`, PLAN 3.15 mục C.4). Studio
// không nhập `@faibotic/hal`: tên khớp, servo ghép đôi, khớp khoá và servo phụ (bánh xe) đều lấy từ mô tả.
import type {
  ArmCapabilities,
  ArmConnectRequest,
  ArmDescription,
  ArmRole,
  JointSpec,
} from '@faibotic/contracts';
import { MOTORS } from './motors.ts';
import {
  M1_LITE_STATIONS,
  M1_LITE_TRAM_BAN_TYPE,
  M1_LITE_TYPE,
  isM1Lite,
  liteTypeOf,
  type M1LiteStation,
} from './m1lite.ts';

/** Loại tay leader duy nhất ở đợt 1: một leader SO-101 lái cả SO-101 lẫn Faibot M1. */
export const LEADER_TYPE = 'so101_leader';

/** Loại follower chọn được ở màn Thiết bị. */
export const FOLLOWER_TYPES = ['so101_follower', 'faibot_m1', M1_LITE_TYPE] as const;
export type FollowerType = (typeof FOLLOWER_TYPES)[number];

/**
 * Loại follower của Platform bản dùng thử: không có Faibot M1 bản đầy đủ (bản build không đóng gói cảnh và lưới 3D
 * của nó, chờ bản 6+1); M1 bản gọn chạy trên bus ảo, không cần lưới 3D.
 */
// Bản dùng thử công khai 25/11: chỉ SO-101; M1 bản gọn thêm lại ở đợt sau.
export const TRIAL_FOLLOWER_TYPES: readonly FollowerType[] = ['so101_follower'];

/** Loại follower chọn được theo bản build (`trial`: Platform bản dùng thử). */
export function followerTypes(trial: boolean): readonly FollowerType[] {
  return trial ? TRIAL_FOLLOWER_TYPES : FOLLOWER_TYPES;
}

/** Tên hiển thị của loại tay. */
export const ROBOT_LABEL: Readonly<Record<string, string>> = {
  so101_leader: 'SO-101',
  so101_follower: 'SO-101',
  faibot_m1: 'Faibot M1',
  [M1_LITE_TYPE]: 'Faibot M1 bản gọn',
  [M1_LITE_TRAM_BAN_TYPE]: 'Faibot M1 bản gọn (trạm bàn)',
};

/** Tên hiển thị của một loại tay; loại lạ thì trả nguyên mã loại. */
export function robotLabel(type: string): string {
  return ROBOT_LABEL[type] ?? type;
}

/**
 * Loại tay gửi trong `connect` theo vai và lựa chọn follower; bản gọn theo cấu hình robot (`station`, mặc định robot
 * di động): trạm bàn là `faibot_m1_lite_tram_ban`.
 */
export function connectType(
  role: ArmRole,
  follower: FollowerType,
  station: M1LiteStation = 'di_dong',
): string {
  if (role === 'leader') return LEADER_TYPE;
  return follower === M1_LITE_TYPE ? liteTypeOf(station) : follower;
}

/**
 * Bus của Faibot M1 bản gọn theo file cấu hình servo mặc định của plugin (tay trái, tay phải; bánh và lift nằm trên
 * hai bus này). Platform không nhập `@faibotic/hal` nên chép tên ở đây; e2e trên robot ảo bắt lệch tên.
 */
export const M1_LITE_BUSES = ['left', 'right'] as const;

/**
 * Bus của Faibot M1 v0.5 theo plugin `faibot_m1` (`spec.SERVO_BUS` của robot): `left` = BUS_L (tay trái), `right` =
 * BUS_R (tay phải), `base` = BUS_B (bánh xe và lift). Chép tên ở đây như `M1_LITE_BUSES`; e2e trên robot ảo bắt lệch.
 */
export const M1_BUSES = ['left', 'right', 'base'] as const;

/** Tên bus của một loại tay: SO-101 một bus `main`, Faibot M1 ba bus, bản gọn hai bus. */
function busNamesOf(type: string): readonly string[] {
  if (isM1Lite(type)) return M1_LITE_BUSES;
  return type === 'faibot_m1' ? M1_BUSES : ['main'];
}

/** Bus gửi trong `connect`, cổng USB theo thứ tự chọn. */
export function connectBuses(
  type: string,
  source: 'fake' | 'webserial',
  ports: readonly number[] = [],
): ArmConnectRequest['buses'] {
  const names = busNamesOf(type);
  const out: Record<string, ArmConnectRequest['buses'][string]> = {};
  names.forEach((n, i) => {
    const portIndex = ports[i];
    out[n] =
      source === 'fake'
        ? { kind: 'fake' }
        : { kind: 'webserial', ...(portIndex !== undefined ? { portIndex } : {}) };
  });
  return out;
}

/** Số cổng USB cần chọn khi nối tay loại này. */
export function portsNeeded(type: string): number {
  return busNamesOf(type).length;
}

/** Phần `Storage` cần dùng; test truyền bản trong bộ nhớ. */
export type ChoiceStorage = Pick<Storage, 'getItem' | 'setItem'>;

const CHOICE_KEY = 'faibotic.robot/follower';

function defaultStorage(): ChoiceStorage | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

const STATION_KEY = 'faibotic.robot/m1lite-station';

/** Cấu hình robot bản gọn đã chọn trên máy này; chưa có hoặc giá trị lạ: robot di động. */
export function loadLiteStation(kv: ChoiceStorage | null = defaultStorage()): M1LiteStation {
  const v = kv?.getItem(STATION_KEY);
  return (M1_LITE_STATIONS as readonly string[]).includes(v ?? '')
    ? (v as M1LiteStation)
    : 'di_dong';
}

/** Lưu cấu hình robot bản gọn. */
export function saveLiteStation(
  t: M1LiteStation,
  kv: ChoiceStorage | null = defaultStorage(),
): void {
  try {
    kv?.setItem(STATION_KEY, t);
  } catch {
    // Kho đầy hoặc bị chặn: lựa chọn chỉ giữ trong phiên.
  }
}

/** Lựa chọn follower đã lưu trên máy này; chưa có, giá trị lạ hoặc không có trong `allowed`: SO-101. */
export function loadFollowerType(
  kv: ChoiceStorage | null = defaultStorage(),
  allowed: readonly FollowerType[] = FOLLOWER_TYPES,
): FollowerType {
  const v = kv?.getItem(CHOICE_KEY);
  return (allowed as readonly string[]).includes(v ?? '') ? (v as FollowerType) : 'so101_follower';
}

/** Lưu lựa chọn follower (giữ qua lần mở Platform sau). */
export function saveFollowerType(
  t: FollowerType,
  kv: ChoiceStorage | null = defaultStorage(),
): void {
  try {
    kv?.setItem(CHOICE_KEY, t);
  } catch {
    // Kho đầy hoặc bị chặn: lựa chọn chỉ giữ trong phiên.
  }
}

/** Vai của một servo trong bảng: servo chính của khớp, servo thứ hai của cặp, servo phụ (bánh xe). */
export type ServoKind = 'joint' | 'pair' | 'aux';

/** Một dòng của bảng servo. */
export interface ServoRow {
  readonly servo: string;
  readonly motorId: number;
  readonly model: string;
  /** Khớp servo này lái; servo phụ: `null`. */
  readonly joint: string | null;
  readonly kind: ServoKind;
  /** Servo lắp đối xứng (quay ngược servo chính). */
  readonly mirrored: boolean;
  /** Khớp chỉ đọc (`JointSpec.locked`): không bật torque, không nhận lệnh. */
  readonly locked: boolean;
  /** Được đo khi calibrate: servo của khớp không khoá; servo phụ và khớp khoá không đo. */
  readonly measured: boolean;
  /** Bus chứa servo (tay nhiều bus); tay một bus: `undefined`. */
  readonly bus?: string | undefined;
  /** Servo của lift theo mm (về gốc mỗi phiên, không có mục trong file calibration). */
  readonly lift: boolean;
}

function jointRows(j: JointSpec): ServoRow[] {
  const servos = j.servos && j.servos.length > 0 ? j.servos : null;
  const locked = j.locked === true;
  const lift = (j.key ?? '').endsWith('.height_mm');
  if (servos === null) {
    return [
      {
        servo: j.name,
        motorId: j.motorId,
        model: j.model,
        joint: j.name,
        kind: 'joint',
        mirrored: false,
        locked,
        measured: !locked && !lift,
        bus: j.bus,
        lift,
      },
    ];
  }
  return servos.map((s, i) => ({
    servo: s.name,
    motorId: s.motorId,
    model: s.model,
    joint: j.name,
    kind: i === 0 ? 'joint' : 'pair',
    mirrored: s.mirrored === true,
    locked,
    measured: !locked && !lift,
    bus: s.bus ?? j.bus,
    lift,
  }));
}

/** Mọi servo trên bus của tay: theo thứ tự khớp của plugin (cặp liền nhau), rồi servo phụ. */
export function servoRows(
  d: Pick<ArmDescription, 'joints' | 'auxServos'> & { readonly capabilities?: ArmCapabilities },
): ServoRow[] {
  // Bánh của đế đã khai trần (bản gọn) là bánh lái được; bánh còn lại chỉ tắt torque.
  const wheels = new Set(d.capabilities?.base?.wheels.map((w) => w.servo) ?? []);
  return [
    // Trục vận tốc thân đế là trục ảo, không có servo: không có dòng.
    ...d.joints.filter((j) => j.command !== 'velocity').flatMap(jointRows),
    ...d.auxServos.map((s) => ({
      servo: s.name,
      motorId: s.motorId,
      model: s.model,
      joint: null,
      kind: 'aux' as const,
      mirrored: s.mirrored === true,
      locked: !wheels.has(s.name),
      measured: false,
      bus: s.bus,
      lift: false,
    })),
  ];
}

/** Tên mọi servo (dừng khẩn phải tắt đủ danh sách này). */
export function servoNames(d: Pick<ArmDescription, 'joints' | 'auxServos'>): string[] {
  return servoRows(d).map((r) => r.servo);
}

/**
 * Mục của file calibration LeRobot theo mô tả (tay khác SO-101): servo của khớp vị trí theo độ hoặc % (cả servo B của
 * cặp), rồi servo phụ (bánh, offset 0, 0–4095 như LeKiwi). Khớp lift theo mm và trục vận tốc không có mục.
 */
export function lerobotServoNames(d: Pick<ArmDescription, 'joints' | 'auxServos'>): string[] {
  return [
    ...d.joints
      .filter((j) => j.command !== 'velocity' && (j.key ?? `${j.name}.pos`).endsWith('.pos'))
      .flatMap((j) => (j.servos && j.servos.length > 0 ? j.servos.map((s) => s.name) : [j.name])),
    ...d.auxServos.map((s) => s.name),
  ];
}

/** Tay có bảng servo riêng ở màn Thiết bị (mô tả khác SO-101): calibration định dạng riêng, hoặc bản gọn. */
export function hasServoTable(d: ArmDescription | null | undefined): boolean {
  return isDeviceFormat(d) || isM1Lite(d?.type);
}

/** Tay có calibration định dạng riêng (không phải file LeRobot). */
export function isDeviceFormat(d: ArmDescription | null | undefined): boolean {
  return typeof d?.capabilities.calibrationFormat === 'string';
}

/** Tên khớp của tay theo mô tả; chưa có mô tả (runtime cũ, chưa kết nối): 6 khớp SO-101. */
export function jointNames(d: ArmDescription | null | undefined): readonly string[] {
  return d ? d.joints.map((j) => j.name) : MOTORS;
}

/** Khớp khoá của tay (chỉ đọc). */
export function lockedJoints(d: ArmDescription | null | undefined): ReadonlySet<string> {
  return new Set(d?.joints.filter((j) => j.locked === true).map((j) => j.name) ?? []);
}

/** Đơn vị hiển thị của một khớp theo `norm`: `%` cho `range_0_100`, `range_m100_100`; còn lại độ. */
export function jointUnit(j: Pick<JointSpec, 'norm'>): '%' | '°' {
  return j.norm === 'degrees' ? '°' : '%';
}

/**
 * Việc bị khoá với loại follower này kèm lý do (PLAN 3.15 mục G); `null` khi làm được. Hiện rõ trên màn, không ẩn im
 * lặng. Ghi dataset với Faibot M1 đã mở (ADR ghi dataset M1: action đủ 13 chiều); chạy policy vẫn khoá.
 */
export function lockedFeature(
  followerType: string | undefined,
  feature: 'record' | 'run',
): string | null {
  if (isM1Lite(followerType) && feature === 'run') {
    const dims =
      followerType === M1_LITE_TRAM_BAN_TYPE ? '12 chiều của trạm bàn' : '16 chiều của bản gọn';
    return `Chưa chạy được policy với Faibot M1 bản gọn: chưa có model nào được huấn luyện cho ${dims}. Chạy policy hiện chỉ dành cho SO-101.`;
  }
  if (followerType !== 'faibot_m1' || feature === 'record') return null;
  return 'Chưa chạy được policy với Faibot M1: chưa có model nào được huấn luyện cho 15 khớp của M1. Chạy policy hiện chỉ dành cho SO-101.';
}
