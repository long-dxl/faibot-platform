// SPDX-License-Identifier: Apache-2.0
// C4. Lớp trừu tượng tay robot: plugin, thiết bị, quy trình calibrate, chẩn đoán, ghép khớp.
import type { LeRobotCalibration, NormMode } from '../data/calibration.ts';
import type { DeviceCalibrationDoc } from '../data/calibration.ts';
import type { ErrorCodeOf } from '../infra/errors.ts';
import type { SerialTransport } from './transport.ts';

/** Phiên bản API plugin; tăng khi đổi phá vỡ `ArmPlugin`. */
export const PLUGIN_API_VERSION = 1;

/**
 * Một servo vật lý trên bus. Dùng cho khớp nhiều servo (`JointSpec.servos`) và servo không thuộc khớp nào
 * (`ArmPlugin.auxServos`). JSON thuần, qua được RPC.
 */
export interface ServoRef {
  /** Tên servo theo SDK của thiết bị, ví dụ `'left_shoulder_b'`, `'wheel_0'`; duy nhất trong một tay. */
  readonly name: string;
  readonly motorId: number;
  /** Model servo (chuỗi mở như `JointSpec.model`), ví dụ `'sts3215'`, `'sts3095'`. */
  readonly model: string;
  /** Khoá bus trong `capabilities.buses`; tay một bus thì bỏ trống. */
  readonly bus?: string;
  /** Servo lắp đối xứng, quay ngược chiều servo chính của khớp. Vắng: cùng chiều. */
  readonly mirrored?: boolean;
}

/** Một khớp của tay: tên motor kiểu LeRobot, ID trên bus, model servo (chuỗi mở), cách quy đổi, bus chứa nó. */
export interface JointSpec {
  readonly name: string;
  readonly motorId: number;
  /** Ví dụ `'sts3215'`, sau này `'damiao_dm4310'`. */
  readonly model: string;
  readonly norm: NormMode;
  /** Khoá bus trong `capabilities.buses`; tay một bus thì bỏ trống. */
  readonly bus?: string;
  /**
   * Các servo cùng lái khớp này; phần tử đầu là servo chính (trùng `motorId` của khớp). Vắng:
   * một servo, như SO-101.
   */
  readonly servos?: readonly ServoRef[];
  /**
   * Giới hạn mềm của khớp theo đơn vị của `ArmDevice` (độ, hoặc phần trăm theo `norm`). Vắng: biên lấy từ
   * calibration LeRobot như hiện nay.
   */
  readonly limits?: { readonly min: number; readonly max: number };
  /** Khớp chỉ đọc: thiết bị không bật torque, lệnh tới khớp bị bỏ (báo ở `ArmDevice.lastRejected`). */
  readonly locked?: boolean;
  /**
   * Loại lệnh. Vắng: `'position'` như mọi khớp hiện có. `'velocity'` chỉ dùng cho trục thân đế (`BASE_VELOCITY_KEYS`):
   * trục ảo, không có servo riêng (`motorId` = `VIRTUAL_MOTOR_ID`, không có `servos`, `bus`, `limits`); bánh khai ở
   * `ArmPlugin.auxServos` và `ArmCapabilities.base.wheels`, thiết bị tự đổi vận tốc thân sang vận tốc bánh.
   */
  readonly command?: JointCommand;
  /**
   * Khoá đặc trưng đầy đủ trong state, action, dataset, ví dụ `'x.vel'`, `'lift_axis.height_mm'`. Vắng:
   * `<name>.pos`. Luôn là `<name>` cộng một hậu tố trong `JOINT_KEY_SUFFIXES`; `.vel` đi với `'velocity'`,
   * `.pos` và `.height_mm` đi với `'position'`. Khoá trùng giữa các khớp: runtime từ chối plugin.
   */
  readonly key?: string;
}

/** Loại lệnh của một khớp (C4). */
export type JointCommand = 'position' | 'velocity';

/** Hậu tố khoá được phép: vị trí (độ hoặc %), vận tốc thân đế, độ cao lift theo mm (quy ước AlohaMini2). */
export const JOINT_KEY_SUFFIXES = ['.pos', '.vel', '.height_mm'] as const;

/** Khoá vận tốc thân đế theo quy ước LeKiwi: `x.vel`, `y.vel` (m/s), `theta.vel` (độ/s). */
export const BASE_VELOCITY_KEYS = ['x.vel', 'y.vel', 'theta.vel'] as const;

/** `motorId` của khớp ảo (trục vận tốc thân đế): không phải ID servo nào. */
export const VIRTUAL_MOTOR_ID = -1;

/**
 * Một mức trần của đế, áp khi độ cao lift đọc được ≤ `upToHeightMm`. Số do robot cấp theo tính toán chống lật
 * (hệ số ≥ 1,5 kể cả lúc phanh, hai tay duỗi cầm tải); core không tự suy.
 */
export interface BaseLimitStep {
  /** Mốc độ cao lift (mm). Bảng tăng dần nghiêm ngặt. */
  readonly upToHeightMm: number;
  /** Trần độ lớn vận tốc thẳng `hypot(x.vel, y.vel)`, m/s. */
  readonly linearMps: number;
  /** Trần `|theta.vel|`, độ/s. */
  readonly angularDps: number;
  /** Trần gia tốc thẳng, m/s²; dùng cho cả tăng tốc và dốc phanh mềm. */
  readonly linearAccelMps2: number;
  /** Trần gia tốc quay, độ/s². */
  readonly angularAccelDps2: number;
}

/** Một bánh omni: tên servo (phải có trong `ArmPlugin.auxServos`) và góc lắp so với trục `x` của thân, độ. */
export interface OmniWheel {
  readonly servo: string;
  readonly angleDeg: number;
}

/**
 * Đế 3 bánh omni kiểu LeKiwi. Mọi trường bắt buộc: không có trạng thái "khai một nửa". Plugin không khai `base` thì
 * đế khoá: runtime không gửi lệnh nào tới khớp vận tốc (giữ 0), Studio hiện "Đế khoá", không có nút mở.
 */
export interface BaseCapabilities {
  /** Bán kính bánh, m. */
  readonly wheelRadiusM: number;
  /** Khoảng cách tâm thân tới bánh, m. */
  readonly baseRadiusM: number;
  /** Đúng 3 bánh, mỗi servo một lần. */
  readonly wheels: readonly [OmniWheel, OmniWheel, OmniWheel];
  /** Trần vận tốc bánh theo đơn vị thô của servo (bước/s), như `max_raw` của LeKiwi; bão hoà thì co tỉ lệ cả 3 bánh. */
  readonly maxWheelRaw: number;
  /**
   * Trần tốc độ và gia tốc theo độ cao lift (lift càng cao trần càng thấp: mỗi trường không tăng theo dòng). Độ
   * cao dùng để tra là max(độ cao đọc, đích lift). Vượt mức cuối, chưa đọc được hoặc số đọc cũ: đế khoá. Lift chưa
   * về gốc hoặc đang về gốc (sau mất nguồn, dừng khẩn, kết nối lại): độ cao đọc không tin được, đế khoá, không tra
   * bảng. Plugin không có khớp lift: dùng mức cuối.
   */
  readonly limits: readonly [BaseLimitStep, ...BaseLimitStep[]];
  /**
   * Giá trị thanh ghi `Acceleration` (địa chỉ 41, bảng STS của LeRobot 0.6.1) ghi cho bánh lúc `configure`; là
   * gia tốc phanh của servo khi lệnh về 0 (watchdog, dừng khẩn mềm). 0 (không giới hạn) không hợp lệ.
   */
  readonly accelerationReg: number;
  /** Hết hạn này không có lệnh vận tốc mới thì đế về 0 qua dốc phanh, ms. Vắng: 250. */
  readonly watchdogMs?: number;
}

/** Hạn watchdog nguồn lệnh vận tốc mặc định (ms), tách khỏi watchdog 200 ms của khớp vị trí. */
export const BASE_WATCHDOG_DEFAULT_MS = 250;

/**
 * Lift theo mm (khớp có khoá `<name>.height_mm`). Plugin không khai `lift` thì lift khoá: runtime không gửi lệnh tới
 * khớp đó, dataset không ghi được (mục an toàn của bản gọn).
 */
export interface LiftCapabilities {
  /** Giới hạn mềm, mm; `minMm < maxMm`. */
  readonly minMm: number;
  readonly maxMm: number;
  /** Đích không vượt quá độ cao đọc được cộng/trừ giá trị này, mm; tối đa 50. */
  readonly maxLeadMm: number;
  /** Bước đích tối đa mỗi tick, mm; áp cho mọi nguồn lệnh kể cả policy. */
  readonly stepMmPerTick: number;
  /** Hạn về gốc, ms; hết hạn: `hal.lift_homing_timeout`, tắt torque lift. */
  readonly homingTimeoutMs: number;
}

/** Khả năng của một loại tay, để UI bật/tắt chức năng. */
export interface ArmCapabilities {
  readonly torqueControl: boolean;
  readonly autoCalibrate: boolean;
  readonly backdrivable: boolean;
  /** Tên các bus tay cần, ví dụ `['main']` hoặc `['left', 'right']`. */
  readonly buses: readonly string[];
  /**
   * Hạn mỗi lần đọc/ghi của vòng nóng (`readState`, `sendAction`), ms; vòng nóng không thử lại. SO-101: 12
   * (ước lượng, đo lại trên kit). Các đường khác giữ hạn mặc định của bus.
   */
  readonly hotIoTimeoutMs: number;
  /**
   * Định dạng calibration riêng của thiết bị, ví dụ `'faibot-m1-calibration/1'` (C3 `DeviceCalibrationDoc`).
   * Có trường này thì thiết bị không dùng file LeRobot: `applyCalibration`, `useCalibration`, `finish`,
   * `validate` ném `hal.calibration_invalid`; calibrate xong bằng `finishDevice`, nạp bằng
   * `useDeviceCalibration`. Vắng: file LeRobot như hiện nay.
   */
  readonly calibrationFormat?: string;
  /** Đế di động. Vắng: đế khoá (xem `BaseCapabilities`). */
  readonly base?: BaseCapabilities;
  /** Lift theo mm. Vắng: lift khoá (xem `LiftCapabilities`). */
  readonly lift?: LiftCapabilities;
  /**
   * Tên motor (như `lastStatus()`) mà bit OVERLOAD chỉ là cảnh báo `runtime.servo` `bus.stall`, không gây `fault`: kẹp giữ
   * vật chặt bật bảo vệ quá tải là chuyện bình thường (chốt 25/11/2026). Quá nhiệt ở các motor này vẫn gây
   * `fault`. Vắng: OVERLOAD giữ ≥ 200 ms ở mọi motor follower gây `fault` `bus.stall`.
   */
  readonly stallWarnOnly?: readonly string[];
}

/** Ngữ cảnh kết nối: mỗi bus một transport đã mở. */
export interface ConnectContext {
  readonly transports: Readonly<Record<string, SerialTransport>>;
}

/** Một bước trong quy trình calibrate, UI hiện hướng dẫn và chờ người dùng. */
export interface CalibrationStep {
  readonly id: string;
  /** Khoá thông điệp hướng dẫn (i18n ở Studio). */
  readonly messageKey: string;
  /** `'wait_user'`: chờ bấm tiếp; `'record_range'`: ghi biên độ khi người dùng xoay khớp. */
  readonly kind: 'wait_user' | 'record_range';
}

/** Biên độ đang ghi của một motor ở bước `record_range` (giá trị thô của servo). */
export interface RangeSample {
  readonly min: number;
  readonly max: number;
  readonly current: number;
}

/** Móc theo dõi một bước calibrate. */
export interface CalibrationStepHooks {
  /**
   * Bước `record_range`: gọi sau mỗi lần đọc của vòng ghi (min/max tính trên mọi lần đọc), và một lần cuối
   * khi vòng dừng. Không có khớp quay đủ vòng (SO-101: `wrist_roll`).
   */
  readonly onRange?: (motors: Readonly<Record<string, RangeSample>>) => void;
}

/**
 * Quy trình calibrate theo trình tự LeRobot; trả về calibration dạng file LeRobot. Giữ trạng thái theo
 * từng thiết bị: bước đầu chụp `read_calibration` làm bản lưu, `cancel` ghi lại bản này xuống servo.
 */
export interface CalibrationProcedure {
  readonly steps: readonly CalibrationStep[];
  /**
   * Chạy một bước trên thiết bị đã kết nối. Bước `record_range` chạy tới khi gọi `stopRecording`
   * (promise trả về khi vòng ghi đã dừng). Sai thứ tự bước: `hal.calibration_invalid`.
   */
  runStep(device: ArmDevice, stepId: string, hooks?: CalibrationStepHooks): Promise<void>;
  /** Dừng bước `record_range` đang chạy, giữ biên độ đã ghi. */
  stopRecording(device: ArmDevice): Promise<void>;
  /**
   * Kết thúc: tính calibration, ghi xuống servo như `write_calibration` ở cuối `calibrate()` của LeRobot,
   * trả calibration. Motor có `range_min == range_max`: ném `hal.calibration_invalid`, không ghi gì, phiên
   * vẫn còn (ghi lại biên độ hoặc huỷ). Ghi lỗi giữa chừng: ghi lại bản chụp rồi ném. Bên gọi không gọi
   * `applyCalibration` thêm lần nữa.
   */
  finish(device: ArmDevice): Promise<LeRobotCalibration>;
  /**
   * Huỷ: dừng vòng ghi nếu có, ghi lại bản chụp lấy ở bước đầu xuống servo (Homing_Offset, Min/Max_Position_Limit).
   * Idempotent: không có phiên calibrate thì không làm gì.
   */
  cancel(device: ArmDevice): Promise<void>;
  /** Kiểm một calibration có hợp lệ cho loại tay này không; trả danh sách lỗi, rỗng là hợp lệ. */
  validate(c: LeRobotCalibration): readonly Diagnostic[];
  /**
   * Kết thúc quy trình với thiết bị có `capabilities.calibrationFormat`: tính calibration theo định dạng riêng,
   * không ghi EEPROM, thiết bị dùng luôn bản này để quy đổi. Thiếu số đo hoặc số đo sai (lệch tư thế chuẩn):
   * `hal.calibration_invalid`, phiên vẫn còn. Thiết bị kiểu LeRobot không có hàm này.
   */
  finishDevice?(device: ArmDevice): Promise<DeviceCalibrationDoc>;
  /** Kiểm một calibration định dạng riêng; trả danh sách lỗi, rỗng là hợp lệ. Sai `format` hay `robotType` là lỗi. */
  validateDevice?(doc: DeviceCalibrationDoc): readonly Diagnostic[];
}

/** Mức độ của một mục chẩn đoán. */
export type DiagnosticLevel = 'ok' | 'warn' | 'error';

/** Một mục chẩn đoán: theo motor, có mã lỗi và số đo; thông điệp tiếng Việt do Studio dịch từ mã. */
export interface Diagnostic {
  readonly motor: string | null;
  readonly level: DiagnosticLevel;
  readonly code: ErrorCodeOf<'bus'> | ErrorCodeOf<'hal'> | null;
  readonly values?: Readonly<Record<string, number>>;
}

/** Báo cáo dừng khẩn của một tay. */
export interface EmergencyTorqueReport {
  /** Gói tắt torque đã ra transport ít nhất một lần (ở mọi bus của tay). */
  readonly sent: boolean;
  /** Đã đọc lại Torque_Enable = 0 ở mọi motor. */
  readonly confirmed: boolean;
  /** Motor còn bật torque hoặc không trả lời lần đọc lại. */
  readonly unconfirmed: readonly string[];
}

/** Một tay đã kết nối. Mọi lệnh đi qua `runtime`, UI không gọi trực tiếp. */
export interface ArmDevice {
  /** Đọc trạng thái: khoá đầy đủ của khớp (`JointSpec.key`, vắng là `<motor>.pos`), giá trị đơn vị LeRobot. */
  readState(): Promise<Record<string, number>>;
  /** Gửi lệnh đã qua lớp an toàn: khoá đầy đủ của khớp như `readState`, đơn vị LeRobot. */
  sendAction(a: Readonly<Record<string, number>>): Promise<void>;
  /** Bật/tắt torque; bật thì soft start (ghi Goal = Present trước). */
  setTorque(on: boolean): Promise<void>;
  /**
   * Cấu hình servo như `configure()` của LeRobot 0.6.1 (trễ trả lời, gia tốc, PID, giới hạn gripper; follower
   * bật lại torque kiểu soft start, leader để tắt). Ghi EEPROM. `connect` không gọi; runtime gọi khi vào phiên
   * teleop, ghi dữ liệu, rollout và sau `finishCalibration`. Lỗi giữa chừng: follower vẫn bật lại torque,
   * lỗi có mã `bus.*` được ném lại. Riêng hai trường hợp torque không được bật lại: đọc `Present_Position`
   * cho soft start lỗi (ném lỗi đó, tránh giật về goal cũ); bus đang bị chốt dừng khẩn (ném `bus.halted`).
   * Tay không cần cấu hình thì không làm gì.
   */
  configure(): Promise<void>;
  /**
   * Tắt torque khẩn (PLAN 3.5): gọi đường khẩn của mọi bus (`FeetechBus.emergencyTorqueOff`), không chờ
   * mutex của runtime. Sau lệnh này bus bị chốt (`bus.halted`) tới khi gọi `resume`. Không ném lỗi: kết quả
   * nằm trong báo cáo.
   */
  emergencyTorqueOff(): Promise<EmergencyTorqueReport>;
  /** Gỡ chốt dừng khẩn của mọi bus; runtime gọi lúc `reset`. */
  resume(): void;
  /** Đọc Torque_Enable của mọi motor; `true` khi có ít nhất một motor đang bật. Không ghi gì. */
  readTorque(): Promise<boolean>;
  /**
   * Ghi offset và giới hạn xuống servo như `write_calibration` của LeRobot; dùng calibration này để quy đổi.
   * Còn motor bật torque: ném `hal.torque_on`, không ghi gì (HAL không tự nhả torque). Motor có `Lock ≠ 0`
   * thì ghi `Lock = 0` trước để giá trị được lưu qua tắt nguồn; ghi xong đọc lại, lệch thì ném
   * `hal.calibration_mismatch`. Kết thúc với `Lock = 0`, torque tắt.
   */
  applyCalibration(c: LeRobotCalibration): Promise<void>;
  /** Đọc calibration đang có trên servo như `read_calibration` của LeRobot (`drive_mode` luôn 0). Chỉ đọc, không đổi trạng thái thiết bị. */
  readCalibration(): Promise<LeRobotCalibration>;
  /**
   * Dùng `c` (thường là file) để quy đổi khi trùng servo như `is_calibrated` của LeRobot: đọc servo, đòi trùng
   * `range_min`, `range_max`, `homing_offset` ở mọi motor và `validate` của plugin không lỗi. Không ghi gì.
   * Lệch hoặc thiếu motor: ném `hal.calibration_mismatch`; giá trị không hợp lệ: lỗi của `validate`.
   */
  useCalibration(c: LeRobotCalibration): Promise<void>;
  diagnose(): Promise<readonly Diagnostic[]>;
  /**
   * Byte lỗi trong gói trạng thái hợp lệ gần nhất của từng motor (gồm cả gói trả lời `SYNC_READ` của
   * `readState`), theo tên motor; chưa có gói nào thì 0. Đồng bộ, không IO: runtime gọi ngay sau mỗi lần
   * `readState` thành công để theo dõi quá nhiệt mà không thêm gói nào vào tick. Bit theo `FEETECH_ERROR_BIT`.
   * Khác LeRobot có chủ ý: `_sync_read` của LeRobot 0.6.1 bỏ qua byte này.
   */
  lastStatus(): Readonly<Record<string, number>>;
  /** Nhiệt độ từng motor (°C, `Present_Temperature`), một `SYNC_READ`; chỉ gọi ngoài vòng nóng (lúc vào phiên). */
  readTemperatures(): Promise<Record<string, number>>;
  /** Đang calibrate dở thì huỷ trước (ghi lại bản chụp như `CalibrationProcedure.cancel`), tắt torque rồi đóng. */
  disconnect(): Promise<void>;
  /**
   * Dùng calibration định dạng riêng để quy đổi (thiết bị có `capabilities.calibrationFormat`). Không ghi
   * EEPROM. Thiết bị tự kiểm, không dựa vào `validateDevice` (tuỳ chọn, chỉ trả danh sách chẩn đoán), theo thứ tự:
   * - `doc.format` khác `capabilities.calibrationFormat`, `doc.robotType` khác `ArmPlugin.type`, thiếu servo
   *   hoặc số không hữu hạn hay ngoài miền của định dạng: ném `hal.calibration_invalid`, không đọc servo.
   * - Đọc lại vị trí: lệch so với calibration (ví dụ hai servo của một cặp lệch quá ngưỡng trong khung khớp):
   *   ném `hal.calibration_mismatch`.
   * Ném lỗi thì bản đang dùng giữ nguyên (kể cả khi chưa có bản nào). Runtime đổi lỗi do sai `format` hay
   * `robotType` thành `runtime.invalid_argument` với `detail.field = 'calibration'` (C5 `RuntimeDeviceApi`).
   */
  useDeviceCalibration?(doc: DeviceCalibrationDoc): Promise<void>;
  /**
   * Biên lệnh theo khoá đầy đủ của khớp (`JointSpec.key`, vắng là `<khớp>.pos`), đơn vị của thiết bị; đồng bộ,
   * không IO. Có thì runtime dùng thay biên suy từ calibration LeRobot. Khớp vận tốc không có trong bảng (trần lấy
   * từ `capabilities.base`); khớp lift theo mm. Quy tắc (an toàn, không có nhánh "không kẹp"):
   * - Khớp `locked` không có trong bảng; runtime không gửi lệnh cho khớp đó.
   * - Khớp không `locked` mà thiếu khoá `<khớp>.pos`, hoặc `min`/`max` không hữu hạn hay `min > max`: runtime
   *   từ chối lệnh của khớp đó (không gửi, không kẹp theo biên khác).
   * - Bảng rỗng, hoặc gọi khi chưa có calibration đang dùng: runtime không gửi lệnh nào (thiết bị ném
   *   `hal.not_calibrated` ở `sendAction` nếu vẫn nhận được lệnh).
   * - Biên phải nằm trong `JointSpec.limits` của khớp. Lệch nhau thì runtime lấy giao của hai khoảng (biên hẹp
   *   hơn); giao rỗng: từ chối lệnh của khớp đó.
   * - Kẹp của runtime là lớp ngoài: thiết bị VẪN tự kẹp theo giới hạn mềm của mình trong `sendAction`
   *   (chốt cuối), không tin lệnh đã được kẹp.
   */
  commandBounds?(): Readonly<Record<string, { readonly min: number; readonly max: number }>>;
  /**
   * Gỡ lỗi chốt của thiết bị (ví dụ lệch cặp `hal.pair_mismatch`); không bật lại torque, không IO. Runtime gọi
   * trong `reset()` sau `resume()`. Chỉ xoá chốt, KHÔNG xác nhận cặp đã hết lệch: thiết bị có hàm này thì
   * `setTorque(true)` PHẢI đọc lại mọi cặp ghép đôi trước khi bật, còn lệch quá ngưỡng (hay servo của cặp im
   * lặng, báo lỗi) thì ném `hal.pair_mismatch`, không bật servo nào, chốt lại lỗi; như cách kiểm
   * `hal.out_of_soft_limits`.
   */
  clearFault?(): void;
  /** Khoá `<khớp>.pos` bị bỏ ở lần `sendAction` gần nhất (khớp `locked`); đồng bộ, không IO. */
  lastRejected?(): readonly string[];
  /**
   * Về gốc lift (thiết bị có `capabilities.lift`); giữ bus tới khi xong. Hết `lift.homingTimeoutMs` hoặc kẹt: ném
   * `hal.lift_homing_timeout`, tắt torque lift, về "chưa về gốc". Runtime gọi qua C5 `RuntimeMotionApi.homeLift`, chỉ
   * khi đế đã dừng. Plugin khai `lift` mà thiết bị thiếu hàm này hoặc `liftHomed`: runtime từ chối plugin.
   */
  homeLift?(): Promise<void>;
  /**
   * Lift đã về gốc và còn gốc (chưa mất vì fault, dừng khẩn, mất nguồn, ngắt); đồng bộ, không IO. `false` thì runtime
   * không gửi khoá lift, không cho ghi dataset, và thiết bị ném `hal.lift_not_homed` nếu vẫn nhận lệnh lift.
   */
  liftHomed?(): boolean;
}

/** Một loại tay (SO-101 leader/follower, sau này tay khác). */
export interface ArmPlugin {
  readonly pluginApiVersion: typeof PLUGIN_API_VERSION;
  /** Ví dụ `'so101_follower'`, `'so101_leader'`. */
  readonly type: string;
  readonly joints: readonly JointSpec[];
  readonly capabilities: ArmCapabilities;
  /** Kết nối; không ghi Torque_Enable (tay đang giữ không rơi, tay đang thả không giật). */
  connect(ctx: ConnectContext): Promise<ArmDevice>;
  readonly calibration: CalibrationProcedure;
  /**
   * Servo trên bus không thuộc khớp nào (ví dụ bánh xe). Không có trong state, action, dataset. Runtime và UI
   * không ra lệnh, không bật torque; tắt torque, dừng khẩn, ngắt kết nối luôn gồm các servo này. Vắng: không có.
   *
   * Các trường tuỳ chọn thêm ở PLAN 3.15 (`auxServos`, `JointSpec.servos`, `JointSpec.limits`, `JointSpec.locked`,
   * `ArmCapabilities.calibrationFormat`, `ArmDevice.commandBounds`) đổi ngữ nghĩa an toàn. Runtime chưa xử lý
   * một trường nào trong số đó PHẢI từ chối nạp plugin khai trường đó (`runtime.invalid_argument`, lúc
   * `connect`), không được bỏ qua im lặng: bỏ qua `auxServos` thì dừng khẩn thiếu servo, bỏ qua `locked` thì
   * ra lệnh cho khớp khoá. Cùng quy tắc cho các trường thêm ở bản gọn (`JointSpec.command`, `JointSpec.key`,
   * `ArmCapabilities.base`, `ArmCapabilities.lift`): bỏ qua `base` thì mất trần tốc độ, bỏ qua `key` thì ghi nhầm
   * vận tốc thành vị trí. Với `JointMap.motion` và `JointMapRule.leaderArm`, runtime chưa hỗ trợ thì từ chối bảng
   * ghép (`runtime.invalid_joint_map`): bỏ qua `leaderArm` thì leader thứ nhất lái nhầm cả hai tay.
   */
  readonly auxServos?: readonly ServoRef[];
}

/** Một dòng ghép khớp leader → follower: `follower = leader · scale + offset` (đơn vị LeRobot). */
export interface JointMapRule {
  readonly leader: string;
  readonly follower: string;
  readonly scale: number;
  readonly offset: number;
  /**
   * Leader nguồn của dòng này. Vắng hoặc `'primary'`: tay vai trò `leader` của `RuntimeApi`. `'second'`: leader thứ
   * hai (C5 `RuntimeSecondLeaderApi`, gói hai leader: mỗi leader lái một tay). Leader được chỉ tới chưa kết nối:
   * `runtime.invalid_joint_map`.
   */
  readonly leaderArm?: LeaderArm;
}

/** Leader nguồn của một dòng ghép (C4). */
export type LeaderArm = 'primary' | 'second';

/** Ghép leader/follower khai báo tường minh, không đoán theo tên. */
export interface JointMap {
  readonly leaderType: string;
  readonly followerType: string;
  readonly rules: readonly JointMapRule[];
  /**
   * Khớp follower (theo tên) không có leader, nhận lệnh từ nguồn UI (C5 `RuntimeMotionApi.setMotionCommand`):
   * trục đế, lift, và khớp tay vị trí lái bằng jog (mặc định của bản gọn: không có leader). Lệnh jog vẫn qua kẹp
   * giới hạn mềm và lọc an toàn như lệnh từ leader. Một khớp không được vừa có trong `rules` vừa ở đây; khớp khoá
   * (kể cả đế khoá vì thiếu `capabilities.base`, lift khoá vì thiếu `capabilities.lift`) không được ở đây. `rules`
   * rỗng mà có `motion`: phiên chạy không cần leader (`leaderType` bỏ qua). Vắng: không có.
   */
  readonly motion?: readonly string[];
}
