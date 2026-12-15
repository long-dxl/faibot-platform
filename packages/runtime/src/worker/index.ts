// SPDX-License-Identifier: Apache-2.0
// Điểm ghép của control.worker (WP-206): dựng trọn chuỗi runtime ↔ HAL (plugin SO-101) ↔ StsBus ↔
// transport WebSerial hoặc bus ảo, theo `ArmConnectRequest`. Thư mục này là nơi duy nhất của runtime
// được nhập `@faibotic/sim`. Phần phục vụ RPC (C6) ở phía Studio gọi các phương thức của đối tượng trả về.
import type {
  ArmConnectRequest,
  ArmPlugin,
  ArmRole,
  CalibrationStep,
  ConnectContext,
  DeviceCalibrationDoc,
  JointMap,
  RuntimeApi,
  RuntimeDeviceApi,
  RuntimeMotionApi,
  RuntimeRolloutApi,
  RuntimeSecondLeaderApi,
  SerialTransport,
} from '@faibotic/contracts';
import {
  createM1LitePlugin,
  createM1Plugin,
  createSo101Plugin,
  defaultM1CalibrationDoc,
  M1_PAIRS,
  M1_LITE_ROBOT_TYPE,
  M1_LITE_TRAM_BAN_ROBOT_TYPE,
  M1_ROBOT_TYPE,
  M1_SERVOS,
  type M1LiteMode,
} from '@faibotic/hal';
import {
  M1_LITE_SIM_BASE,
  M1_LITE_SIM_LIFT_CAPS,
  M1_LITE_SIM_LIFT_CONTROL,
  M1_LITE_SIM_LIFT_PARAMS,
  type M1Fault,
  type M1LiteSimFault,
} from '@faibotic/sim';
import { v0_6_1 } from '@faibotic/lerobot-compat';
import {
  FakeSerialTransport,
  WebSerialTransport,
  type WebSerialPortLike,
} from '@faibotic/transport';
import { PerformanceClock, type Clock } from '../clock.ts';
import { failure } from '../errors.ts';
import type { RolloutEmit, RolloutHostApi } from '../rollout/index.ts';
import { Runtime } from '../runtime.ts';
import type { RuntimeDeps, RuntimeEmit, RuntimeOptions, RuntimeRecordPort } from '../types.ts';
import { lerobotDatasetMeta } from './meta.ts';
import {
  BasicRig,
  type SimBus,
  type SimClock,
  type SimM1,
  type SimM1Lite,
  type SimMotion,
  type SimRig,
  type SimServo,
} from './rig.ts';

// Cổng camera C8 cho control.worker (Studio chỉ được nhập điểm vào `worker` của runtime).
export { cameraPortSource, type CameraPortLike, type CameraPortSource } from '../rollout/index.ts';
export { LEROBOT_ROBOT_TYPE, lerobotDatasetMeta } from './meta.ts';
export {
  BasicRig,
  type BasicRigOptions,
  type SimArm,
  type SimBus,
  type SimClock,
  type SimM1,
  type SimM1Lite,
  type SimM1Servo,
  type SimMotion,
  type SimRig,
  type SimServo,
} from './rig.ts';
/** Bộ kit ảo của @faibotic/sim (twin trên mô hình động học), truyền qua `ControlRuntimeOptions.rig`. */
export {
  VirtualRig,
  type VbusRequest,
  type VirtualRigOptions,
  type VirtualStsBusOptions,
} from '@faibotic/sim';

/** Lỗi giả trên robot ảo; `none` gỡ mọi lỗi đã đặt. Cùng danh sách Studio đang dùng. */
export const SIM_FAULTS = [
  'none',
  'overheat',
  'low_voltage',
  'disconnect',
  'motor_missing',
  'bus_timeout',
  'stuck_joint',
] as const;

/** Một loại lỗi giả. */
export type SimFault = (typeof SIM_FAULTS)[number];

/**
 * Lỗi giả theo loại tay, chỉ có ở tay có servo ghép đôi (Faibot M1). Tay SO-101 từ chối bằng
 * `runtime.invalid_argument` (`detail.field = 'fault'`). Tên `pair_mismatch` trùng `DEVICE_SIM_FAULTS` của Studio.
 */
export const DEVICE_SIM_FAULTS = [
  'pair_mismatch',
  'servo_overload',
  'wheel_torque_on',
  'outside_soft_limits',
  'right_arm_pushed',
  'lift_raised',
] as const;

/** Một lỗi giả theo loại tay. */
export type DeviceSimFault = (typeof DEVICE_SIM_FAULTS)[number];

/**
 * Lỗi giả trên Faibot M1 ảo: servo hay khớp nhận lỗi, và lỗi `VirtualM1.inject` tương ứng (`condition` là tình trạng
 * servo của bus ảo). Studio dùng `servo`/`joint` để ghi nhãn (`faultLabel`). M1 v0.5 (P-L) mỗi khớp một servo, không có
 * cặp ghép đôi: lỗi `pair_mismatch` không áp được, runtime từ chối (`runtime.invalid_argument`, `detail.field =
 * 'fault'`).
 */
export const M1_SIM_FAULTS: Readonly<
  Record<
    Exclude<SimFault | DeviceSimFault, 'none' | 'bus_timeout' | 'disconnect' | 'pair_mismatch'>,
    {
      readonly target: string;
      readonly fault: M1Fault | 'overheat' | 'low_voltage' | M1SimPush;
    }
  >
> = {
  // servo vai trái (STS3095): servo gánh nặng nhất, như elbow_flex của SO-101
  overheat: { target: 'left_shoulder', fault: 'overheat' },
  low_voltage: { target: 'left_shoulder', fault: 'low_voltage' },
  // servo yaw cổ tay trái (ID 21, mới ở v0.5) không trả lời gói nào (cả quảng bá); diagnose và mọi SYNC_READ thấy thiếu
  motor_missing: {
    target: 'left_wrist_yaw',
    fault: { kind: 'silent', servo: 'left_wrist_yaw' },
  },
  // khuỷu trái kẹt lệch 30° khỏi tư thế chuẩn: đo zero lệch quá 15° nên calibrate báo hal.calibration_invalid
  stuck_joint: { target: 'left_elbow', fault: { push: { left_elbow: (30 * Math.PI) / 180 } } },
  // bit OVERLOAD và tải 900 ‰ ở servo vai trái
  servo_overload: {
    target: 'left_shoulder',
    fault: { kind: 'overload', servo: 'left_shoulder', loadPermille: 900 },
  },
  // ba bánh xe đang bật torque, như đế vừa chạy SDK khác
  wheel_torque_on: { target: 'wheel_0,wheel_1,wheel_2', fault: { kind: 'wheel_torque_on' } },
  // cổ tay gập trái ngoài giới hạn mềm 10°: bật torque bị từ chối (hal.out_of_soft_limits)
  outside_soft_limits: {
    target: 'left_wrist_flex',
    fault: { kind: 'outside_soft_limits', joint: 'left_wrist_flex' },
  },
  // người đẩy tay phải (xoay vai 0,3 rad, gập khuỷu 0,2 rad) khi tay đang giữ lực: servo kéo về goal
  right_arm_pushed: {
    target: 'right_pan,right_elbow',
    fault: { push: { right_pan: 0.3, right_elbow: 0.2 } },
  },
  // lift bị nâng 0,1 m từ ngoài (lift khoá, runtime chỉ đọc)
  lift_raised: { target: 'lift', fault: { push: { lift: 0.1 } } },
};

/**
 * Sự kiện cơ học một lần trên M1 ảo (không phải lỗi servo): dời khớp theo độ lệch (rad; lift: m) so với vị trí hiện
 * tại, như người đẩy tay đang giữ lực (servo kéo về goal của nó) hay lift bị nâng từ ngoài (lift khoá, chỉ đọc). Dùng
 * để thử dataset M1: action của khớp giữ yên là goal giữ, không theo vị trí đọc; action lift theo vị trí đọc.
 */
export interface M1SimPush {
  readonly push: Readonly<Record<string, number>>;
}

/**
 * Lỗi giả riêng của Faibot M1 bản gọn ảo (`simM1LiteFault`), mỗi tên một lỗi `VirtualM1Lite.inject`: bánh sau kẹt, lift
 * kẹt (về gốc hỏng `hal.lift_homing_timeout`), lift lỡ mọi gói đọc vị trí (`hal.lift_not_homed`), mất nguồn servo cổ
 * tay gập phải hay cả bus `right` (`hal.motor_missing`). `none` gỡ hết.
 */
export const M1_LITE_SIM_FAULTS: Readonly<Record<string, M1LiteSimFault | null>> = Object.freeze({
  none: null,
  wheel_stall: { kind: 'wheel_stall', wheel: 'base_back_wheel' },
  lift_stall: { kind: 'lift_stall' },
  lift_read_drop: { kind: 'lift_read_drop' },
  power_loss_servo: { kind: 'power_loss', servo: 'arm_right_wrist_flex' },
  power_loss_bus: { kind: 'power_loss', bus: 'right' },
});

/** Servo tay của M1 bản gọn ảo nhận các lỗi giả chung (`overheat`, `low_voltage`, `motor_missing`, `stuck_joint`). */
const LITE_SIM_JOINT = 'arm_left_wrist_flex';

/**
 * Cấu hình test của M1 bản gọn trong control.worker (`ControlRuntimeOptions.m1LiteTestConfig`): khai `base` và `lift`
 * theo số giả của gói sim (không phải số robot), công tắc dưới đọc từ robot ảo. Mặc định không dùng: đế và lift khoá.
 */
export function m1LiteSimPluginOptions(homeSwitch: () => Promise<boolean>) {
  return {
    base: M1_LITE_SIM_BASE,
    lift: {
      caps: M1_LITE_SIM_LIFT_CAPS,
      leadMmPerRev: M1_LITE_SIM_LIFT_PARAMS.leadMmPerRev,
      direction: M1_LITE_SIM_LIFT_PARAMS.direction,
      switchHeightMm: M1_LITE_SIM_LIFT_PARAMS.switchHeightMm,
      ...M1_LITE_SIM_LIFT_CONTROL,
      homeSwitch,
    },
  };
}

/**
 * Chế độ của loại plugin Faibot M1 bản gọn: `faibot_m1_lite` là `di_dong`, `faibot_m1_lite_tram_ban` là `tram_ban`;
 * loại khác `null`.
 */
export function m1LiteModeOfType(type: string | undefined): M1LiteMode | null {
  return type === M1_LITE_TRAM_BAN_ROBOT_TYPE
    ? 'tram_ban'
    : type === M1_LITE_ROBOT_TYPE
      ? 'di_dong'
      : null;
}

const isDeviceSimFault = (f: string): f is DeviceSimFault =>
  (DEVICE_SIM_FAULTS as readonly string[]).includes(f);

/** Thời gian một lượt quét kẹp của M1 ảo ở bước ghi biên độ (mở → đóng → mở), ms. */
export const M1_GRIPPER_SWEEP_MS = 2400;
const M1_SWEEP_STEP_MS = 20;

/** Lệnh chỉ có khi tay kết nối qua bus ảo. */
export interface SimControlApi {
  /**
   * Đặt lỗi giả cho một tay ảo, thay lỗi đặt trước đó; `none` gỡ hết. `overheat`, `low_voltage` ở servo 3
   * (`elbow_flex`); `motor_missing` (servo không trả lời gói nào), `stuck_joint` (khớp kẹt cơ khí) ở servo 4
   * (`wrist_flex`); `disconnect` rút USB ảo. `bus_timeout` chưa hỗ trợ: `runtime.invalid_argument`.
   */
  simFault(p: { readonly role: ArmRole; readonly fault: SimFault }): Promise<void>;
  /** Ghi sẵn calibration đúng của tay ảo đang kết nối (qua HAL), để teleop mà không calibrate. Chỉ khi `idle`. */
  simPresetCalibration(role: ArmRole): Promise<void>;
  /**
   * Twin: "người" đặt góc khớp của tay ảo (radian theo tên motor), như tay đẩy leader. Chỉ đổi vị trí cơ học
   * ở khớp đang tắt torque; không ghi `Goal_Position`, không đi vòng qua lớp an toàn (follower vẫn nhận lệnh
   * qua teleop, `JointMap`, `SafetyConfig`). Dừng clip đang chạy. Tay không nối qua bus ảo (WebSerial):
   * `runtime.invalid_argument`, không có gói nào ra bus.
   */
  twinSetJoints(p: {
    readonly role: ArmRole;
    readonly joints: Readonly<Record<string, number>>;
  }): Promise<void>;
  /** Twin: chạy một clip chuyển động của người cầm (`hold`, `trajectory`, `sweep`). Cùng ràng buộc như trên. */
  twinPlay(p: { readonly role: ArmRole; readonly clip: SimMotion }): Promise<void>;
}

/**
 * Lỗi giả theo loại tay (`DEVICE_SIM_FAULTS`). Studio (`control-host.ts`) chỉ chuyển lỗi loại này tới runtime có
 * `acceptsDeviceFaults === true`.
 */
export interface DeviceSimControlApi {
  readonly acceptsDeviceFaults: true;
  /**
   * Như `SimControlApi.simFault`, nhận thêm lỗi của `DEVICE_SIM_FAULTS`. Tay Faibot M1 ảo: mọi lỗi rơi vào servo ở
   * `M1_SIM_FAULTS`; tay SO-101 nhận lỗi theo loại tay: `runtime.invalid_argument` (`detail.field = 'fault'`).
   */
  simFault(p: { readonly role: ArmRole; readonly fault: SimFault | DeviceSimFault }): Promise<void>;
}

/** Lỗi giả riêng của Faibot M1 bản gọn ảo (thêm, không đổi `SimControlApi` mà Studio đang phục vụ). */
export interface M1LiteSimControlApi {
  /** Đặt một lỗi của `M1_LITE_SIM_FAULTS` cho M1 bản gọn ảo đang kết nối, thay lỗi trước; `none` gỡ hết. */
  simM1LiteFault(p: { readonly role: ArmRole; readonly fault: string }): Promise<void>;
}

/** Toàn bộ API control.worker phục vụ. */
export type ControlApi = RuntimeApi & SimControlApi;

/**
 * Đối tượng `createControlRuntime` trả về: `ControlApi`, phần rollout của C5 (`RuntimeRolloutApi`, phục vụ qua
 * RPC), phần thiết bị định dạng riêng (`RuntimeDeviceApi`, PLAN 3.15 C.4; Studio phục vụ thêm qua RPC khi cần), và
 * `RolloutHostApi` (điểm ghép gọi thẳng để trao cổng policy, cổng camera; không qua RPC).
 */
export type ControlRuntimeApi = ControlApi &
  DeviceSimControlApi &
  M1LiteSimControlApi &
  RuntimeRolloutApi &
  RuntimeDeviceApi &
  RuntimeMotionApi &
  RuntimeSecondLeaderApi &
  RolloutHostApi;

/** Cổng nối tiếp đã cấp quyền (thường là `navigator.serial`). */
export interface SerialPorts {
  getPorts(): Promise<readonly WebSerialPortLike[]>;
}

export interface ControlRuntimeOptions {
  readonly emit: RuntimeEmit;
  /** Đồng hồ chung của runtime, HAL và bus ảo; mặc định `PerformanceClock`. */
  readonly clock?: Clock;
  /** Bộ kit ảo; mặc định `BasicRig` trên cùng đồng hồ. Khi `VirtualRig` của sim vào nhánh chính thì truyền nó vào đây. */
  readonly rig?: SimRig;
  /** Nguồn cổng WebSerial; mặc định `navigator.serial`. */
  readonly serial?: SerialPorts;
  /**
   * Plugin theo `type`; mặc định SO-101 leader, follower và Faibot M1 (`faibot_m1`, chỉ bus ảo tới khi
   * `M1_LIMITS_HARDWARE_READY`) trên cùng đồng hồ.
   */
  readonly plugins?: Readonly<Record<string, ArmPlugin>>;
  readonly options?: RuntimeOptions;
  /**
   * Tự cho tay ảo chuyển động (mặc định `true`): leader chạy `trajectory` khi bắt đầu teleop, tay đang
   * calibrate chạy `sweep` khi bắt đầu bước ghi biên độ, nếu tay đang đứng yên.
   */
  readonly autoMotion?: boolean;
  /**
   * Đầu control.worker của cổng ghi tới recorder.worker (`MessagePort` main trao lúc khởi động). Không có thì
   * `openDataset` báo `runtime.recorder_unavailable`.
   */
  readonly recordLink?: RuntimeRecordPort;
  /**
   * Phát `runtime.policy`, `runtime.rollout` (C5 rollout). Tách khỏi `emit` để kiểu `emit` của bên dùng cũ không
   * phải đổi; không có thì không phát (UI vẫn đọc được qua `getPolicy`, `getRollout`).
   */
  readonly emitRollout?: RolloutEmit;
  /** Phát `runtime.motion` (C5 `RuntimeMotionApi`, bản gọn); không có thì không phát (đọc qua `getMotion`). */
  readonly emitMotion?: RuntimeDeps['emitMotion'];
  /** Phát `runtime.second_leader.joints` (C5 `RuntimeSecondLeaderApi`); không có thì không phát. */
  readonly emitSecondLeader?: RuntimeDeps['emitSecondLeader'];
  /**
   * Plugin `faibot_m1_lite` mặc định dùng cấu hình test (`m1LiteSimPluginOptions`: đế và lift mở theo số giả của gói
   * sim, công tắc dưới của robot ảo) để e2e chạy được đế và lift trên bus ảo. Mặc định `false`: đế và lift khoá. Không
   * áp khi truyền `plugins`.
   */
  readonly m1LiteTestConfig?: boolean;
  /**
   * Robot ảo bản gọn vật lý cố định cho vai follower (`single`: có đế và lift; `tram_ban`: chỉ hai tay), dùng cho mọi
   * chế độ kết nối, để thử chọn sai chế độ (`hal.config_mismatch`). Vắng: robot ảo theo chế độ kết nối. Không áp khi
   * truyền `rig`.
   */
  readonly m1LitePhysical?: 'single' | 'tram_ban';
}

const BAUD = 1_000_000;
/** Tốc độ quỹ đạo tự động của leader ảo khi bắt đầu teleop (xem `startTeleop`). */
export const AUTO_TRAJECTORY_SPEED = 0.5;
const SIM_MOTOR = 3; // elbow_flex: khớp gánh nặng nhất, nơi đặt quá nhiệt và điện áp thấp
const SIM_JOINT = 4; // wrist_flex: thiếu servo và kẹt khớp (cùng nhãn Studio)
/** ID servo "thiếu" chuyển sang: ngoài 1–6 của SO-101, khác ID quảng bá. */
const HIDDEN_ID = 200;

/**
 * Bộ quy đổi để lớp an toàn suy biên kẹp: cùng bản LeRobot (`v0_6_1`) mà HAL dùng để quy đổi, nên biên
 * kẹp và phép quy đổi của HAL không lệch nhau (PLAN 3.6 mục 6).
 */
const lerobotNormalizer: RuntimeDeps['createNormalizer'] = (calibration, joints) =>
  v0_6_1.createNormalizer({
    calibration,
    motors: Object.fromEntries(
      joints.map((j) => [j.name, { id: j.motorId, model: j.model, norm: j.norm }]),
    ),
  });

/**
 * Đồng hồ của bus ảo. `sleep` chỉ trả về khi `now()` đã thật sự tiến (tới mốc hẹn và khác lúc gọi):
 * trong worker của Chrome, `performance.now()` bị làm thô (100 µs khi trang không cross-origin isolated)
 * còn `setTimeout(0)` có thể dậy sớm hơn bước đó. Nếu trả về khi đồng hồ chưa nhích, `FakeSerialTransport`
 * coi là peer đứng yên và trả gói rỗng: mọi lần đọc bus ảo hết hạn ngay (`bus.timeout`).
 */
export function simClockOf(c: Clock): SimClock {
  return {
    now: () => c.now(),
    sleep: async (ms) => {
      const start = c.now();
      const at = start + Math.max(0, ms);
      await c.sleepUntil(at);
      while (ms > 0 && (c.now() < at || c.now() === start)) await c.sleepUntil(c.now());
    },
  };
}

/**
 * Calibration đúng của một M1 ảo (`faibot-m1-calibration/1`): như `default_calibration()` của SDK, zero theo độ lệch
 * lắp ráp của chính tay ảo đó. Kẹp và lift giữ số mặc định (M1 ảo dùng đúng số đó).
 */
export function m1SimCalibration(zeros: Readonly<Record<string, number>>): DeviceCalibrationDoc {
  const doc = defaultM1CalibrationDoc();
  const servos: Record<string, Record<string, number>> = {};
  for (const [name, v] of Object.entries(doc.servos)) {
    servos[name] = 'zero' in v && name in zeros ? { ...v, zero: zeros[name]! } : { ...v };
  }
  return { ...doc, servos };
}

/** ID servo M1 theo tên SDK (bảng của plugin). */
function m1ServoId(name: string): number {
  const s = M1_SERVOS.find((x) => x.name === name);
  if (!s) throw failure('runtime.internal', `không có servo M1 ${name}`);
  return s.id;
}

/** Servo SDK của một khớp M1 (servo chính, và servo B nếu là cặp ghép đôi). */
function m1ServosOf(joint: string): string[] {
  const b = M1_PAIRS[joint];
  return b ? [joint, b] : [joint];
}

function defaultSerial(): SerialPorts | undefined {
  const nav = (globalThis as { navigator?: { serial?: SerialPorts } }).navigator;
  return nav?.serial;
}

/** Runtime của control.worker, thêm phần giả lập. */
class ControlRuntime
  extends Runtime
  implements ControlApi, DeviceSimControlApi, M1LiteSimControlApi
{
  readonly acceptsDeviceFaults = true as const;
  private readonly rig: SimRig;
  private readonly auto: boolean;
  private readonly simRoles: Set<ArmRole>;
  /** Loại tay ảo theo vai trò (`faibot_m1` hay SO-101), ghi lúc mở transport. */
  private readonly simTypes: Map<ArmRole, string>;
  private readonly simClock: SimClock;
  private readonly connected = new Set<ArmRole>();
  /** Servo đang bị "rút" bằng lỗi giả `motor_missing`, theo tay. */
  private readonly hidden = new Map<ArmRole, SimServo>();
  /** Lượt quét kẹp của M1 ảo theo vai trò (tăng để dừng lượt đang chạy). */
  private readonly m1Sweep = new Map<ArmRole, { epoch: number; running: boolean }>();

  constructor(
    deps: RuntimeDeps,
    rig: SimRig,
    auto: boolean,
    simRoles: Set<ArmRole>,
    simTypes: Map<ArmRole, string>,
    simClock: SimClock,
  ) {
    super(deps);
    this.rig = rig;
    this.auto = auto;
    this.simRoles = simRoles;
    this.simTypes = simTypes;
    this.simClock = simClock;
  }

  private isM1(role: ArmRole): boolean {
    return this.simTypes.get(role) === M1_ROBOT_TYPE;
  }

  private isM1Lite(role: ArmRole): boolean {
    return m1LiteModeOfType(this.simTypes.get(role)) !== null;
  }

  /** M1 bản gọn ảo của vai trò (đã kiểm `isM1Lite`). */
  private simM1Lite(role: ArmRole): SimM1Lite {
    this.requireSim(role);
    if (!this.rig.m1Lite) {
      throw failure('runtime.invalid_argument', 'bộ kit ảo không có Faibot M1 bản gọn', { role });
    }
    return this.rig.m1Lite(role, m1LiteModeOfType(this.simTypes.get(role)) ?? 'di_dong');
  }

  override async connect(req: ArmConnectRequest) {
    const info = await super.connect(req);
    this.connected.add(req.role);
    return info;
  }

  override async disconnect(role: ArmRole): Promise<void> {
    try {
      await super.disconnect(role);
    } finally {
      // Runtime bỏ tay khỏi `arms` cả khi HAL ném (không tắt được torque); bị từ chối trước khi ngắt
      // (đang dừng khẩn) thì tay vẫn còn.
      if (this.armInfo(role) === null) this.connected.delete(role);
    }
  }

  override async startTeleop(p: { readonly map: JointMap; readonly fps: number }): Promise<void> {
    await super.startTeleop(p);
    if (
      this.auto &&
      this.simRoles.has('leader') &&
      !this.isM1('leader') &&
      !this.isM1Lite('leader')
    ) {
      const leader = this.rig.arm('leader');
      if (leader.currentMotion.motion.kind === 'hold' || leader.currentMotion.done) {
        // Nửa tốc độ: khớp nhanh nhất (wrist_roll, khoảng 170°/s ở tốc độ 1) vượt giới hạn bước mặc định
        // của lớp an toàn (5 đơn vị/tick ở 30 Hz = 150°/s), follower bị kẹp bước và tụt xa leader. Ở 0,5 mọi
        // khớp dưới 90°/s, như người cầm leader thật.
        leader.play({ kind: 'trajectory', seed: 1, speed: AUTO_TRAJECTORY_SPEED });
      }
    }
  }

  override async runCalibrationStep(p: {
    readonly role: ArmRole;
    readonly stepId: string;
  }): Promise<void> {
    const steps: readonly CalibrationStep[] = await this.listCalibrationSteps(p.role);
    const step = steps.find((s) => s.id === p.stepId);
    if (
      this.auto &&
      step?.kind === 'record_range' &&
      this.simRoles.has(p.role) &&
      this.isM1(p.role)
    ) {
      // M1 ảo: người cầm mở rồi đóng hai kẹp (bước `gripper_range`)
      const sw = this.m1Sweep.get(p.role);
      if (!sw?.running) this.startM1Sweep(p.role, this.simM1(p.role));
    } else if (
      this.auto &&
      step?.kind === 'record_range' &&
      this.simRoles.has(p.role) &&
      this.isM1Lite(p.role)
    ) {
      // M1 bản gọn ảo: người cầm quét mọi khớp tay hết biên (calibration LeRobot)
      const lite = this.simM1Lite(p.role);
      if (lite.currentMotion.motion.kind === 'hold' || lite.currentMotion.done) {
        lite.play({ kind: 'sweep' });
      }
    } else if (this.auto && step?.kind === 'record_range' && this.simRoles.has(p.role)) {
      const arm = this.rig.arm(p.role);
      if (arm.currentMotion.motion.kind === 'hold' || arm.currentMotion.done) {
        arm.play({ kind: 'sweep' });
      }
    }
    await super.runCalibrationStep(p);
  }

  /** Kiểm tay là tay ảo đang kết nối; tay chưa kết nối hoặc nối qua WebSerial thì từ chối, không chạm bus. */
  private requireSim(role: ArmRole): void {
    if (!this.simRoles.has(role) || !this.connected.has(role)) {
      throw failure('runtime.invalid_argument', `tay ${role} không phải tay ảo đang kết nối`, {
        role,
      });
    }
  }

  /** Tay ảo SO-101 của vai trò. */
  private simArm(role: ArmRole) {
    this.requireSim(role);
    return this.rig.arm(role);
  }

  /** M1 ảo của vai trò (đã kiểm `isM1`). */
  private simM1(role: ArmRole): SimM1 {
    this.requireSim(role);
    if (!this.rig.m1) {
      throw failure('runtime.invalid_argument', 'bộ kit ảo không có Faibot M1', { role });
    }
    return this.rig.m1(role);
  }

  simFault(p: {
    readonly role: ArmRole;
    readonly fault: SimFault | DeviceSimFault;
  }): Promise<void> {
    return Promise.resolve().then(() => {
      if (!(SIM_FAULTS as readonly string[]).includes(p.fault) && !isDeviceSimFault(p.fault)) {
        throw failure('runtime.invalid_argument', `không có lỗi giả ${String(p.fault)}`, {
          field: 'fault',
        });
      }
      this.requireSim(p.role);
      if (p.fault === 'bus_timeout') {
        throw failure('runtime.invalid_argument', `lỗi giả ${p.fault} chưa hỗ trợ trên bus ảo`, {
          fault: p.fault,
        });
      }
      if (this.isM1(p.role)) {
        this.simFaultM1(p.role, p.fault);
        return;
      }
      if (this.isM1Lite(p.role)) {
        this.simFaultM1Lite(p.role, p.fault);
        return;
      }
      if (isDeviceSimFault(p.fault)) {
        throw failure(
          'runtime.invalid_argument',
          `lỗi giả ${p.fault} chỉ có ở tay có servo ghép đôi`,
          {
            field: 'fault',
            fault: p.fault,
            role: p.role,
          },
        );
      }
      const bus = this.simArm(p.role).bus;
      // Mỗi lần đặt thay lỗi cũ (như ô chọn một giá trị ở màn Kiểm tra), không cộng dồn.
      this.clearSimFaults(p.role, bus);
      switch (p.fault) {
        case 'none':
          return;
        case 'disconnect':
          bus.unplug();
          return;
        case 'overheat':
        case 'low_voltage':
          bus.setCondition(SIM_MOTOR, p.fault);
          return;
        case 'motor_missing': {
          // Đổi ID: servo im lặng với mọi gói gửi tới ID cũ (ping, đọc, SYNC_READ), như đứt dây tới nó.
          const s = bus.servo(SIM_JOINT)!;
          s.setRaw('ID', HIDDEN_ID);
          this.hidden.set(p.role, s);
          return;
        }
        case 'stuck_joint':
          // Kẹt cơ khí: không xoay được bằng tay khi calibrate; không bật bit OVERLOAD (torque đang tắt).
          bus.servo(SIM_JOINT)!.stalled = true;
          return;
      }
    });
  }

  /** Gỡ mọi lỗi giả của M1 bản gọn ảo: cắm lại các bus, hết tình trạng servo, hết lỗi inject. */
  private clearM1LiteFaults(lite: SimM1Lite): void {
    for (const b of lite.layout.buses) lite.bus(b).replug();
    lite.clearFaults();
    const j = lite.layout.arm[LITE_SIM_JOINT]!.a;
    for (const c of ['overheat', 'low_voltage', 'stall'] as const)
      lite.bus(j.bus).setCondition(j.id, c, false);
  }

  /**
   * Lỗi giả chung (`SIM_FAULTS`) trên M1 bản gọn ảo, thay lỗi đặt trước đó: `disconnect` rút mọi bus; `motor_missing`
   * mất nguồn servo cổ tay gập trái; `overheat`, `low_voltage`, `stuck_joint` là tình trạng của servo đó. Lỗi theo
   * loại tay của M1 cũ (cặp ghép đôi...): `runtime.invalid_argument`.
   */
  private simFaultM1Lite(
    role: ArmRole,
    fault: Exclude<SimFault | DeviceSimFault, 'bus_timeout'>,
  ): void {
    const lite = this.simM1Lite(role);
    if (isDeviceSimFault(fault)) {
      throw failure('runtime.invalid_argument', `lỗi giả ${fault} không có ở Faibot M1 bản gọn`, {
        field: 'fault',
        fault,
        role,
      });
    }
    this.clearM1LiteFaults(lite);
    const j = lite.layout.arm[LITE_SIM_JOINT]!.a;
    switch (fault) {
      case 'none':
        return;
      case 'disconnect':
        for (const b of lite.layout.buses) lite.bus(b).unplug();
        return;
      case 'motor_missing':
        lite.inject({ kind: 'power_loss', servo: LITE_SIM_JOINT });
        return;
      case 'overheat':
      case 'low_voltage':
        lite.bus(j.bus).setCondition(j.id, fault);
        return;
      case 'stuck_joint':
        lite.bus(j.bus).setCondition(j.id, 'stall');
        return;
    }
  }

  /**
   * Lỗi giả riêng của M1 bản gọn ảo (`M1_LITE_SIM_FAULTS`), thay lỗi đặt trước đó; `none` gỡ hết. Tay khác loại hay
   * tên lạ: `runtime.invalid_argument`.
   */
  simM1LiteFault(p: { readonly role: ArmRole; readonly fault: string }): Promise<void> {
    return Promise.resolve().then(() => {
      if (!Object.prototype.hasOwnProperty.call(M1_LITE_SIM_FAULTS, p.fault)) {
        throw failure('runtime.invalid_argument', `không có lỗi giả ${p.fault}`, {
          field: 'fault',
        });
      }
      this.requireSim(p.role);
      if (!this.isM1Lite(p.role)) {
        throw failure('runtime.invalid_argument', `tay ${p.role} không phải Faibot M1 bản gọn ảo`, {
          role: p.role,
        });
      }
      const lite = this.simM1Lite(p.role);
      this.clearM1LiteFaults(lite);
      const f = M1_LITE_SIM_FAULTS[p.fault];
      if (f) lite.inject(f);
    });
  }

  /** Lỗi giả trên M1 ảo theo `M1_SIM_FAULTS`; thay lỗi đặt trước đó. */
  private simFaultM1(
    role: ArmRole,
    fault: Exclude<SimFault | DeviceSimFault, 'bus_timeout'>,
  ): void {
    const m1 = this.simM1(role);
    if (fault === 'pair_mismatch') {
      throw failure('runtime.invalid_argument', 'Faibot M1 v0.5 không có cặp servo ghép đôi', {
        field: 'fault',
      });
    }
    // gỡ lỗi cũ: cắm lại, hết tình trạng servo, hết lỗi inject
    m1.replug();
    m1.clearFaults();
    for (const t of new Set(Object.values(M1_SIM_FAULTS).map((x) => x.target))) {
      for (const name of t.split(',')) {
        const id = m1ServoId(name);
        const bus = m1.busOf(name);
        if (!bus.servo(id)) continue;
        for (const c of ['overheat', 'low_voltage', 'stall'] as const)
          bus.setCondition(id, c, false);
      }
    }
    if (fault === 'none') return;
    if (fault === 'disconnect') {
      m1.unplug();
      return;
    }
    const spec = M1_SIM_FAULTS[fault];
    if (spec.fault === 'overheat' || spec.fault === 'low_voltage') {
      m1.busOf(spec.target).setCondition(m1ServoId(spec.target), spec.fault);
      return;
    }
    if ('push' in spec.fault) {
      const q = m1.joints();
      m1.setPose(
        Object.fromEntries(Object.entries(spec.fault.push).map(([j, d]) => [j, q[j]! + d])),
      );
      return;
    }
    m1.inject(spec.fault);
  }

  /** Quét hai kẹp của M1 ảo một lượt (mở → đóng → mở), chỉ khớp đang tắt torque; dừng khi lượt mới bắt đầu. */
  private startM1Sweep(role: ArmRole, m1: SimM1): void {
    const prev = this.m1Sweep.get(role);
    const sw = { epoch: (prev?.epoch ?? 0) + 1, running: true };
    this.m1Sweep.set(role, sw);
    const clock = this.simClock;
    const t0 = clock.now();
    void (async () => {
      try {
        for (;;) {
          if (this.m1Sweep.get(role) !== sw) return;
          const u = Math.min(1, (clock.now() - t0) / M1_GRIPPER_SWEEP_MS);
          const x = 100 * Math.abs(2 * u - 1);
          this.placeM1(m1, { left_gripper: x, right_gripper: x });
          if (u >= 1) return;
          await clock.sleep(M1_SWEEP_STEP_MS);
        }
      } finally {
        sw.running = false;
      }
    })();
  }

  private stopM1Sweep(role: ArmRole): void {
    const prev = this.m1Sweep.get(role);
    this.m1Sweep.set(role, { epoch: (prev?.epoch ?? 0) + 1, running: false });
  }

  /** Tay người đặt khớp M1: chỉ khớp mà mọi servo đang tắt torque (servo giữ lực thì tay không đẩy được). */
  private placeM1(m1: SimM1, joints: Readonly<Record<string, number>>): void {
    const free: Record<string, number> = {};
    for (const [j, v] of Object.entries(joints)) {
      if (m1ServosOf(j).every((n) => m1.servo(n).getRaw('Torque_Enable') === 0)) free[j] = v;
    }
    if (Object.keys(free).length > 0) m1.setPose(free);
  }

  /** Gỡ mọi lỗi giả của tay: cắm lại USB, servo về ID cũ, hết quá nhiệt, điện áp thấp, kẹt. */
  private clearSimFaults(role: ArmRole, bus: SimBus): void {
    bus.replug();
    const h = this.hidden.get(role);
    if (h) {
      h.setRaw('ID', SIM_JOINT);
      this.hidden.delete(role);
    }
    for (const c of ['overheat', 'low_voltage', 'stall'] as const)
      bus.setCondition(SIM_MOTOR, c, false);
    const j = bus.servo(SIM_JOINT);
    if (j) j.stalled = false;
  }

  async simPresetCalibration(role: ArmRole): Promise<void> {
    if (this.isM1(role)) {
      // M1: file `faibot-m1-calibration/1` đúng của tay ảo, dùng qua `useDeviceCalibration` (không ghi EEPROM).
      await this.useDeviceCalibration({
        role,
        calibration: m1SimCalibration(this.simM1(role).zeros),
      });
      return;
    }
    if (this.isM1Lite(role)) {
      // M1 bản gọn: file LeRobot đúng của robot ảo, ghi qua HAL như SO-101
      await this.applyCalibration({ role, calibration: this.simM1Lite(role).calibration() });
      return;
    }
    // Ghi qua HAL như người dùng nhập file (applyCalibration chỉ chạy khi idle).
    await this.applyCalibration({ role, calibration: this.simArm(role).calibration() });
  }

  twinSetJoints(p: {
    readonly role: ArmRole;
    readonly joints: Readonly<Record<string, number>>;
  }): Promise<void> {
    return Promise.resolve().then(() => {
      for (const v of Object.values(p.joints)) {
        if (!Number.isFinite(v))
          throw failure('runtime.invalid_argument', 'góc khớp không hữu hạn');
      }
      if (this.isM1(p.role)) {
        const m1 = this.simM1(p.role);
        const known = new Set(Object.keys(m1.joints()));
        const bad = Object.keys(p.joints).filter((j) => !known.has(j));
        if (bad.length > 0) {
          throw failure('runtime.invalid_argument', `không có khớp ${bad.join(', ')}`, {
            field: 'joints',
          });
        }
        this.stopM1Sweep(p.role);
        this.placeM1(m1, p.joints);
        return;
      }
      if (this.isM1Lite(p.role)) {
        const lite = this.simM1Lite(p.role);
        const known = new Set(Object.keys(lite.joints()));
        const bad = Object.keys(p.joints).filter((j) => !known.has(j));
        if (bad.length > 0) {
          throw failure('runtime.invalid_argument', `không có khớp ${bad.join(', ')}`, {
            field: 'joints',
          });
        }
        lite.play({ kind: 'hold' });
        // M1 bản gọn ảo: góc theo độ (như state của plugin), chỉ khớp đang tắt torque
        lite.setJoints(p.joints);
        return;
      }
      this.simArm(p.role).setJoints(p.joints);
    });
  }

  twinPlay(p: { readonly role: ArmRole; readonly clip: SimMotion }): Promise<void> {
    return Promise.resolve().then(() => {
      if (this.isM1(p.role)) {
        // M1 ảo: `hold` dừng, `sweep` quét hai kẹp; M1 là follower, không có quỹ đạo người cầm
        const m1 = this.simM1(p.role);
        if (p.clip.kind === 'trajectory') {
          throw failure('runtime.invalid_argument', 'Faibot M1 ảo không có clip trajectory', {
            field: 'clip',
          });
        }
        if (p.clip.kind === 'hold') this.stopM1Sweep(p.role);
        else this.startM1Sweep(p.role, m1);
        return;
      }
      if (this.isM1Lite(p.role)) {
        if (p.clip.kind === 'trajectory') {
          throw failure(
            'runtime.invalid_argument',
            'Faibot M1 bản gọn ảo không có clip trajectory',
            {
              field: 'clip',
            },
          );
        }
        this.simM1Lite(p.role).play(
          p.clip.kind === 'sweep'
            ? { kind: 'sweep', ms: ((p.clip.msPerJoint ?? 3000) * 4) / 3 }
            : p.clip,
        );
        return;
      }
      this.simArm(p.role).play(p.clip);
    });
  }

  /** Dừng khẩn cũng dừng mọi clip twin đang chạy (người cầm buông tay). */
  override estop(): Promise<void> {
    for (const role of this.simRoles) {
      if (this.isM1(role)) this.stopM1Sweep(role);
      else if (this.isM1Lite(role))
        this.rig
          .m1Lite?.(role, m1LiteModeOfType(this.simTypes.get(role)) ?? 'di_dong')
          .play({ kind: 'hold' });
      else this.rig.arm(role).play({ kind: 'hold' });
    }
    return super.estop();
  }
}

/**
 * Dựng runtime của control.worker. Kết nối `kind: 'fake'` lấy bus của tay ảo cùng vai trò trong `rig`;
 * `kind: 'webserial'` lấy cổng thứ `portIndex` trong `serial.getPorts()`. Cả hai mở ở 1.000.000 baud.
 */
export function createControlRuntime(o: ControlRuntimeOptions): ControlRuntimeApi {
  const clock = o.clock ?? new PerformanceClock();
  const simClock = simClockOf(clock);
  const rig =
    o.rig ??
    new BasicRig({
      clock: simClock,
      ...(o.m1LitePhysical ? { m1Lite: { follower: { layout: o.m1LitePhysical } } } : {}),
    });
  const plugins = o.plugins ?? {
    so101_leader: createSo101Plugin('leader', { clock: simClock }),
    so101_follower: createSo101Plugin('follower', { clock: simClock }),
    [M1_ROBOT_TYPE]: createM1Plugin({ clock: simClock }),
    // M1 bản gọn: chỉ bus ảo (cờ M1_LITE_HARDWARE_READY tắt). Mặc định đế và lift khoá; cấu hình test mở cả hai theo
    // số giả của gói sim, công tắc dưới đọc từ robot ảo của vai trò vừa kết nối
    [M1_LITE_ROBOT_TYPE]: createM1LitePlugin({
      clock: simClock,
      ...(o.m1LiteTestConfig ? m1LiteSimPluginOptions(() => liteSwitch()) : {}),
    }),
    // Trạm bàn (docs bản gọn mục 1.3): 12 khớp tay, không đế, không lift; cấu hình test không áp (không có gì để mở)
    [M1_LITE_TRAM_BAN_ROBOT_TYPE]: createM1LitePlugin({ clock: simClock, mode: 'tram_ban' }),
  };
  const simRoles = new Set<ArmRole>();
  const simTypes = new Map<ArmRole, string>();
  /** Vai trò của M1 bản gọn vừa mở transport qua bus ảo (nguồn công tắc dưới của cấu hình test). */
  let liteRole: ArmRole | null = null;
  /** Số transport ảo của leader SO-101 đang mở (leader thứ nhất và thứ hai). */
  let leaderFakeOpen = 0;
  const liteSwitch = (): Promise<boolean> => {
    if (liteRole === null || !rig.m1Lite) {
      return Promise.reject(new Error('công tắc dưới: không có Faibot M1 bản gọn ảo đang nối'));
    }
    return rig.m1Lite(liteRole, 'di_dong').homeSwitch();
  };

  const openTransports = async (req: ArmConnectRequest): Promise<ConnectContext> => {
    // Cấu hình test (số giả của sim) chỉ cho bus ảo: bản gọn nối qua cổng thật thì từ chối trước khi mở cổng nào.
    if (
      o.m1LiteTestConfig === true &&
      o.plugins === undefined &&
      req.type === M1_LITE_ROBOT_TYPE &&
      !Object.values(req.buses).every((b) => b.kind === 'fake')
    ) {
      throw failure(
        'runtime.invalid_argument',
        'cấu hình test của Faibot M1 bản gọn chỉ dùng với robot ảo',
        { field: 'buses' },
      );
    }
    const opened: SerialTransport[] = [];
    const transports: Record<string, SerialTransport> = {};
    try {
      for (const [name, b] of Object.entries(req.buses)) {
        let t: SerialTransport;
        if (b.kind === 'fake') {
          const liteMode = m1LiteModeOfType(req.type);
          if (liteMode !== null) {
            if (!rig.m1Lite) {
              throw failure('runtime.invalid_argument', 'bộ kit ảo không có Faibot M1 bản gọn', {
                bus: name,
              });
            }
            const lite = rig.m1Lite(req.role, liteMode);
            if (!lite.layout.buses.includes(name)) {
              throw failure(
                'runtime.invalid_argument',
                `Faibot M1 bản gọn ảo không có bus ${name}`,
                {
                  bus: name,
                },
              );
            }
            t = new FakeSerialTransport(lite.bus(name));
          } else if (req.type === M1_ROBOT_TYPE) {
            if (!rig.m1) {
              throw failure('runtime.invalid_argument', 'bộ kit ảo không có Faibot M1', {
                bus: name,
              });
            }
            const m1 = rig.m1(req.role);
            if (!m1.busNames.includes(name)) {
              throw failure('runtime.invalid_argument', `Faibot M1 ảo không có bus ${name}`, {
                bus: name,
              });
            }
            t = new FakeSerialTransport(m1.bus(name));
          } else if (req.role === 'leader' && leaderFakeOpen > 0 && rig.secondLeader) {
            // Đã có leader ảo đang mở: đây là leader thứ hai (`connectSecondLeader`), cho bus ảo riêng.
            t = new FakeSerialTransport(rig.secondLeader().bus);
          } else {
            t = new FakeSerialTransport(rig.arm(req.role).bus);
          }
          if (
            req.role === 'leader' &&
            m1LiteModeOfType(req.type) === null &&
            req.type !== M1_ROBOT_TYPE
          ) {
            leaderFakeOpen += 1;
            const inner = t;
            const close = inner.close.bind(inner);
            let closed = false;
            inner.close = () => {
              if (!closed) {
                closed = true;
                leaderFakeOpen -= 1;
              }
              return close();
            };
          }
        } else if (b.kind === 'webserial') {
          const serial = o.serial ?? defaultSerial();
          if (!serial) throw failure('runtime.invalid_argument', 'trình duyệt không có WebSerial');
          const port = (await serial.getPorts())[b.portIndex ?? 0];
          if (!port) {
            throw failure('runtime.invalid_argument', `không có cổng thứ ${b.portIndex ?? 0}`, {
              bus: name,
            });
          }
          t = new WebSerialTransport(port);
        } else {
          throw failure('runtime.invalid_argument', `transport ${b.kind} chưa hỗ trợ trong worker`);
        }
        await t.open({ baudRate: BAUD });
        opened.push(t);
        transports[name] = t;
      }
    } catch (e) {
      await Promise.allSettled(opened.map((t) => t.close()));
      throw e;
    }
    const kinds = Object.values(req.buses).map((b) => b.kind);
    if (kinds.every((k) => k === 'fake')) simRoles.add(req.role);
    else simRoles.delete(req.role);
    if (req.type === M1_LITE_ROBOT_TYPE)
      liteRole = kinds.every((k) => k === 'fake') ? req.role : null;
    simTypes.set(req.role, req.type);
    return { transports };
  };

  const deps: RuntimeDeps = {
    clock,
    plugins,
    openTransports,
    emit: o.emit,
    createNormalizer: lerobotNormalizer,
    datasetMeta: lerobotDatasetMeta,
    ...(o.recordLink ? { recordLink: o.recordLink } : {}),
    ...(o.options ? { options: o.options } : {}),
    ...(o.emitRollout ? { emitRollout: o.emitRollout } : {}),
    ...(o.emitMotion ? { emitMotion: o.emitMotion } : {}),
    ...(o.emitSecondLeader ? { emitSecondLeader: o.emitSecondLeader } : {}),
  };
  return new ControlRuntime(deps, rig, o.autoMotion ?? true, simRoles, simTypes, simClock);
}
