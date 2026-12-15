// SPDX-License-Identifier: Apache-2.0
// C5. Bề mặt RPC giữa UI và control.worker: phiên, cấu hình an toàn, sự kiện đo.
// Bảng phương thức RPC sinh bằng `MethodMapOf<RuntimeApi>` (C6), nên RPC luôn khớp interface này.
import type { LeRobotCalibration } from '../data/calibration.ts';
import type { DeviceCalibrationDoc } from '../data/calibration.ts';
import type { PolicySpec } from '../data/policy.ts';
import type { PolicySelfTest } from '../data/policy-link.ts';
import type {
  DatasetHandle,
  DatasetRecovery,
  DatasetVideoOptions,
  EpisodeResult,
  StorageStatus,
} from '../data/dataset.ts';
import type { BridgeUrl } from '../infra/bridge.ts';
import type { ContractError } from '../infra/errors.ts';
import type { CameraConfig } from '../ui/camera.ts';
import type { BusError } from './errors.ts';
import type { CalibrationStep, Diagnostic, JointMap, RangeSample } from './hal.ts';
import type { ArmCapabilities, JointSpec, ServoRef } from './hal.ts';
import type { TransportKind } from './transport.ts';

/**
 * Trạng thái phiên điều khiển. `record` = vòng teleop đang chạy và có một episode đang mở; chỉ vào từ `teleop`
 * bằng `startRecord`, ra bằng `stopRecord`/`discardEpisode` (về `teleop`), bị bỏ episode (bóp nhịp, recorder
 * báo lỗi hoặc im, mất số đọc quá 3 tick liền: về `teleop` kèm `error`), `stop()` (chốt episode, về `idle`),
 * `estop`/`fault` (bỏ episode). `calibrate` chỉ vào được từ `idle`; khi đang `calibrate`
 * thì `startTeleop` (và mọi phiên khác) bị từ chối với `runtime.invalid_state`.
 * `estopping`: đang dừng khẩn, chờ báo cáo `emergencyTorqueOff` của mọi tay; mọi tay xác nhận thì vào
 * `estopped`, còn tay chưa xác nhận thì vào `fault` kèm `runtime.estop_incomplete` (không qua `estopped`).
 */
export type SessionState =
  'idle' | 'calibrate' | 'teleop' | 'record' | 'rollout' | 'estopping' | 'estopped' | 'fault';

/** Cờ kèm sự kiện `runtime.state`. Phát lại cùng trạng thái khi cờ đổi. */
export interface RuntimeStateDetail {
  /**
   * Dừng khẩn xảy ra giữa lúc calibrate, bus còn chốt nên chưa ghi lại được bản chụp calibration lấy ở bước
   * đầu: servo có thể đang giữ offset dở dang. `reset` thành công thì runtime ghi lại bản chụp rồi phát
   * `idle` không có cờ. UI cảnh báo không dùng tay cho tới khi cờ tắt.
   */
  readonly restorePending?: boolean;
}

/** Vai trò của một tay trong phiên. */
export type ArmRole = 'leader' | 'follower';

/** Số đo vòng lặp, phát định kỳ (mặc định mỗi giây). */
export interface TickStats {
  readonly hz: number;
  readonly jitterP95Ms: number;
  readonly busErrorRate: number;
  /** Độ trễ leader → follower p95 (ms); `null` khi không teleop. */
  readonly latencyP95Ms?: number | null;
  /** Số tick trễ hạn trong cửa sổ đo. */
  readonly missedDeadlines?: number;
}

/** Cấu hình lớp an toàn (ARCHITECTURE §6). */
export interface SafetyConfig {
  /** Bước tối đa mỗi tick cho từng khớp (đơn vị LeRobot), như `max_relative_target`; `null` là không giới hạn. */
  readonly maxRelativeTarget: number | Readonly<Record<string, number>> | null;
  /** Không có lệnh mới trong khoảng này thì giữ vị trí (mặc định 200). */
  readonly watchdogMs: number;
  /** Kẹp goal trong `[range_min, range_max]` của calibration. */
  readonly clampToRange: boolean;
}

/** Mô tả một tay khi kết nối: loại plugin, vai trò, transport của từng bus. */
export interface ArmConnectRequest {
  readonly role: ArmRole;
  /** Loại plugin, ví dụ `'so101_follower'`. */
  readonly type: string;
  /** Bus → nguồn: cổng WebSerial đã cấp quyền (theo chỉ số trong `getPorts()`) hoặc bus ảo. */
  readonly buses: Readonly<
    Record<string, { readonly kind: TransportKind; readonly portIndex?: number }>
  >;
}

/** Trạng thái một tay đã kết nối, gửi cho UI. */
export interface ArmInfo {
  readonly role: ArmRole;
  readonly type: string;
  /** Từ `ArmDevice.readTorque()` đọc thật trên servo (lúc kết nối và sau mỗi lần đổi), không đặt cứng. */
  readonly torque: boolean;
  /**
   * Đã có calibration đang dùng để quy đổi (qua `useCalibration`, `applyCalibration` hoặc calibrate xong),
   * không phải "servo đã từng được calibrate". Kết nối xong luôn `false` cho tới khi UI chọn calibration;
   * bắt đầu calibrate thì về `false`; huỷ calibrate thì runtime dùng lại bản trước nếu vẫn trùng servo.
   * UI đọc lại bằng `getArm` sau mỗi thao tác đổi calibration, không tự đặt.
   */
  readonly calibrated: boolean;
}

/**
 * Sự kiện một chiều từ control.worker về UI. Khai bằng `type` (không `interface`) để thoả `RpcEventMap` (C6).
 * Mọi mốc thời gian qua ranh giới worker tính bằng `performance.timeOrigin + performance.now()` (ms).
 */
export type RuntimeEvents = {
  readonly 'runtime.state': {
    readonly state: SessionState;
    readonly error?: ContractError;
    /** Cờ kèm trạng thái; không có `detail` nghĩa là mọi cờ tắt. */
    readonly detail?: RuntimeStateDetail;
  };
  readonly 'runtime.tick': TickStats;
  /** Trạng thái khớp mới nhất, khoá `<motor>.pos`, đơn vị LeRobot; gửi ở tần số UI (≤ 30 Hz). */
  readonly 'runtime.joints': {
    readonly role: ArmRole;
    /** `performance.timeOrigin + performance.now()` (ms), so được giữa các worker. */
    readonly t: number;
    readonly values: Readonly<Record<string, number>>;
  };
  readonly 'runtime.error': ContractError;
  /**
   * Biên độ đang ghi ở bước `record_range` (giá trị thô của servo). Gửi tối đa 30 Hz; min/max tính trên
   * mọi lần đọc của vòng ghi, không chỉ trên các mẫu đã gửi; gửi thêm một sự kiện cuối khi dừng.
   * `motors` không có `wrist_roll` (LeRobot cố định 0–4095 cho khớp quay đủ vòng).
   */
  readonly 'runtime.calibration.range': {
    readonly role: ArmRole;
    /** `performance.timeOrigin + performance.now()` (ms). */
    readonly t: number;
    readonly motors: Readonly<Record<string, RangeSample>>;
  };
  /** Trạng thái ghi dataset: khi `phase` đổi, khi bỏ episode, và tối đa 2 Hz lúc `recording` hoặc `saving`. */
  readonly 'runtime.record': RecordStatus;
  /** Cảnh báo servo (byte lỗi trong gói trả lời, hoặc nhiệt độ đọc lúc vào phiên). */
  readonly 'runtime.servo': ServoWarning;
};

/** Dataset cần mở để ghi (C5 record). */
export interface RecordDatasetRequest {
  /** `<namespace>/<tên>` trên Hub. */
  readonly repoId: string;
  /** Phải bằng fps của phiên teleop lúc `startRecord`. */
  readonly fps: number;
  /** C8; tên là `observation.images.<name>`; rỗng là không có video. */
  readonly cameras: readonly CameraConfig[];
  /** C9; mặc định h264. */
  readonly video?: DatasetVideoOptions;
  /**
   * Ghi tiếp dataset đã có (C9 `DatasetBeginOptions.resume`): recorder khôi phục kho rồi nối sau các episode đã
   * chốt. Vắng hoặc `false` mà kho đã có episode: `dataset.state` (`detail.reason = 'exists'`).
   */
  readonly resume?: boolean;
}

/** Pha ghi: chưa mở dataset, đã mở và chờ, đang ghi một episode, đang lưu episode vừa dừng. */
export type RecordPhase = 'closed' | 'ready' | 'recording' | 'saving';

/** Trạng thái ghi dataset gửi cho UI. */
export interface RecordStatus {
  readonly phase: RecordPhase;
  /** Đồng hồ chung (`performance.timeOrigin + performance.now()`, ms). */
  readonly t: number;
  readonly repoId: string | null;
  /** Episode đang mở hoặc đang lưu. */
  readonly episodeIndex: number | null;
  /** Khung đã gửi của episode đang mở (đúng một khung mỗi tick). */
  readonly frames: number;
  /** Episode đã chốt. */
  readonly episodes: number;
  readonly totalFrames: number;
  /** Khung dùng lại số đọc trước hoặc goal cuối (mất gói) của episode đang mở. */
  readonly heldFrames: number;
  /** Tick dùng lại khung camera trước. */
  readonly reusedImages: number;
  /** Hàng đợi mã hoá lớn nhất trong các camera. */
  readonly encodeQueue: number;
  /** `t` của tick − `tCaptureMs`, p95 (ms). */
  readonly imageLagP95Ms: number | null;
  readonly storage: StorageStatus | null;
  readonly lastEpisode?: EpisodeResult;
  /** Lý do bỏ episode gần nhất. */
  readonly error?: ContractError;
  /**
   * Kết quả khôi phục kho lúc `openDataset` (C9 v0.2, chỉ thêm), chuyển tiếp từ recorder. Có khi dataset đã có
   * episode hoặc vừa dọn lần ghi chết giữa chừng; `lostEpisode` là episode bị loại. Mất khi dataset đóng.
   */
  readonly recovery?: DatasetRecovery;
}

/**
 * Cảnh báo một servo. Giữa phiên: byte lỗi trong gói trả lời `SYNC_READ` của `readState` (không thêm gói nào);
 * bit có ở 3 lần đọc liền thì `active: true`, tắt ở 3 lần đọc liền thì `active: false`. Lúc vào phiên: nhiệt
 * độ từ 60 °C (`temperatureC` có giá trị). `bus.overheat` kéo dài 1 s ở follower thì phiên vào `fault` cùng mã.
 * Sự kiện có `temperatureC` là bản chụp một lần lúc vào phiên, không theo dõi tiếp. Vì vậy sẽ không có sự kiện
 * `active: false` nào đi kèm; UI tự gỡ cảnh báo này khi phiên kết thúc hoặc khi người dùng đóng nó.
 */
export interface ServoWarning {
  readonly role: ArmRole;
  /** Đồng hồ chung (ms). */
  readonly t: number;
  readonly motor: string;
  /** `bus.overheat`, `bus.low_voltage`, `bus.stall` (OVERLOAD), `bus.servo_status` (ANGLE, OVERELE). */
  readonly code: BusError;
  readonly active: boolean;
  readonly temperatureC?: number;
}

/** API của control.worker; UI gọi qua RPC (C6), không gọi driver trực tiếp. */
export interface RuntimeApi {
  connect(req: ArmConnectRequest): Promise<ArmInfo>;
  disconnect(role: ArmRole): Promise<void>;
  setTorque(p: { readonly role: ArmRole; readonly on: boolean }): Promise<void>;
  diagnose(role: ArmRole): Promise<readonly Diagnostic[]>;
  /**
   * Bắt đầu teleop leader → follower theo `JointMap`. Bảng có `motion` (C4, bản gọn) thì khớp trong đó nhận lệnh
   * từ `RuntimeMotionApi`; `rules` rỗng mà có `motion` thì không cần leader.
   */
  startTeleop(p: { readonly map: JointMap; readonly fps: number }): Promise<void>;
  /** Dừng phiên hiện tại về `idle`. */
  stop(): Promise<void>;
  /** Dừng khẩn: tắt torque mọi tay, vào `estopped`. */
  estop(): Promise<void>;
  /** Thoát `estopped` hoặc `fault` về `idle` sau khi người dùng xác nhận. */
  reset(): Promise<void>;
  setSafety(c: SafetyConfig): Promise<void>;
  // ---------- Calibrate (C5 v0.1) ----------
  // Trình tự như lerobot 0.6.1: bước đầu (HAL) chụp `read_calibration` làm bản lưu, tắt torque, đặt
  // Operating_Mode = POSITION (0); bước đặt giữa gọi `reset_calibration` (offset 0, giới hạn 0–4095)
  // rồi ghi Homing_Offset xuống EEPROM ngay (`set_half_turn_homings`); bước `record_range` ghi biên độ.
  // C6 không có timeout RPC: mọi promise dưới đây trả về theo ngữ nghĩa ghi ở từng hàm, UI tự đặt
  // thời hạn chờ nếu cần.

  /** Các bước calibrate của loại tay đang kết nối ở vai trò này. */
  listCalibrationSteps(role: ArmRole): Promise<readonly CalibrationStep[]>;
  /**
   * Chạy một bước. Bước đầu chỉ chạy được khi phiên `idle` và đưa phiên sang `calibrate`.
   * Gọi sai thứ tự thì ném `runtime.invalid_state`. Bước `record_range` trả về ngay sau khi vòng đọc
   * bắt đầu, phát `runtime.calibration.range` tới khi `stopCalibrationRange`; chạy lại thì đặt lại min/max.
   */
  runCalibrationStep(p: { readonly role: ArmRole; readonly stepId: string }): Promise<void>;
  /** Dừng bước `record_range`; trả về khi vòng đọc đã dừng. Gọi khi không đang ghi thì không lỗi. */
  stopCalibrationRange(role: ArmRole): Promise<void>;
  /**
   * Kết thúc quy trình: gọi `CalibrationProcedure.finish` (HAL tính calibration và ghi EEPROM như LeRobot;
   * runtime không gọi `applyCalibration` thêm), trả calibration dạng file LeRobot, phiên về `idle`. Motor có
   * `range_min == range_max` thì ném `hal.calibration_invalid` và không ghi gì.
   */
  finishCalibration(role: ArmRole): Promise<LeRobotCalibration>;
  /**
   * Huỷ calibrate: gọi `CalibrationProcedure.cancel` (HAL ghi lại bản chụp `read_calibration` lấy ở bước
   * đầu; runtime không tự chụp, không tự ghi), phiên về `idle`. Runtime cũng gọi khi lỗi, estop hoặc sắp
   * ngắt giữa chừng; `cancel` ném lỗi thì phiên vào `fault`. Idempotent: gọi khi không
   * có phiên calibrate thì không lỗi. Kiểm thử (T1.7): sau khi huỷ, so cả thanh ghi trên servo
   * (VirtualStsBus), không chỉ so file xuất.
   */
  cancelCalibration(role: ArmRole): Promise<void>;
  /**
   * Ghi calibration từ file nhập xuống servo như `write_calibration` (ghi EEPROM). Chỉ chạy khi phiên
   * `idle`, khác thì ném `runtime.invalid_state`. Gọi lại với cùng dữ liệu cho cùng kết quả trên servo.
   */
  applyCalibration(p: {
    readonly role: ArmRole;
    readonly calibration: LeRobotCalibration;
  }): Promise<void>;
  /**
   * Dùng một calibration (thường là file trên máy) để quy đổi, không ghi gì xuống servo (C4 `useCalibration`,
   * PLAN 3.6 mục 2). Đọc servo, đòi trùng `homing_offset`, `range_min`, `range_max` như `is_calibrated` của
   * LeRobot; lệch thì ném `hal.calibration_mismatch` và calibration đang dùng giữ nguyên. UI gọi lúc kết nối:
   * file trùng servo, hoặc bản đọc từ servo khi người dùng đồng ý. Đang có phiên điều khiển: `runtime.busy`;
   * đang calibrate tay này: `runtime.invalid_state`.
   */
  useCalibration(p: {
    readonly role: ArmRole;
    readonly calibration: LeRobotCalibration;
  }): Promise<void>;
  /** Đọc calibration hiện có trên servo (như `read_calibration`); luôn trả dữ liệu đọc được, UI tự so với file. */
  readCalibration(role: ArmRole): Promise<LeRobotCalibration>;
  getState(): Promise<SessionState>;
  /** Trạng thái hiện tại của một tay (`torque` đọc lại gần nhất, `calibrated`); chưa kết nối thì `null`. */
  getArm(role: ArmRole): Promise<ArmInfo | null>;

  // ---------- Ghi dataset (C5 record, PLAN 3.7 điểm 1) ----------
  // Runtime là chủ phiên; recorder.worker nhận lệnh qua cổng ghi (`record-link.ts`). Recorder không trả lời
  // `open` trong 5 s, hoặc im quá 1 s lúc `record`/`saving`: `runtime.recorder_unavailable`.

  /**
   * Mở dataset; chạy khi `idle` hoặc `teleop`, không đổi `SessionState`. Cần follower đã kết nối (tên đặc trưng
   * lấy từ khớp của follower); chưa kết nối: `runtime.invalid_state` với `detail.role = 'follower'` (cùng mã các
   * thao tác khác dùng khi thiếu tay). Đã mở: `runtime.invalid_state`. Lỗi kho do recorder báo đi lên nguyên mã:
   * kho đã có dataset mà không `resume` thì `dataset.state` (`exists`), kho đang bị khoá thì `dataset.state`
   * (`locked`), `resume` lệch `info.json` thì `dataset.meta_invalid` (`resume_mismatch`).
   */
  openDataset(p: RecordDatasetRequest): Promise<RecordStatus>;
  /**
   * Mở một episode; chỉ từ `teleop` (khác: `runtime.invalid_state`), `teleop` → `record`. Chưa `openDataset`:
   * `runtime.invalid_state`; đang `saving`: `runtime.busy`; `fps` lệch phiên: `runtime.invalid_argument`; camera
   * chưa `streaming`: `camera.disconnected` (recorder báo).
   */
  startRecord(p: { readonly task: string }): Promise<{ readonly episodeIndex: number }>;
  /** `record` → `teleop` ngay; promise xong khi episode đã nằm trong kho. Không đang `record`: `runtime.invalid_state`. */
  stopRecord(): Promise<EpisodeResult>;
  /** `record` → `teleop`; không ghi gì; episode kế tiếp dùng lại chỉ số này. Gọi thừa không lỗi. */
  discardEpisode(): Promise<void>;
  /** Đóng writer; chạy khi `idle` hoặc `teleop` và không còn `saving` (`runtime.busy`). Chưa mở: `runtime.invalid_state`. */
  finalizeDataset(): Promise<DatasetHandle>;
  getRecord(): Promise<RecordStatus>;
}

// ---------- Rollout bằng policy (C5 rollout) ----------
// Tách khỏi `RuntimeApi` để bản cài `RuntimeApi` sẵn có không phải đổi: control.worker phục vụ
// `MethodMapOf<RuntimeApi & RuntimeRolloutApi>` và phát `RuntimeEvents & RuntimeRolloutEvents`.
// - Không có token, URL hay byte model trên RPC của `RuntimeRolloutApi`. Main tải model vào Cache Storage (C10)
//   và trao cho control.worker một cổng policy (`policy-link.ts`) và một cổng camera (C8 `CameraImageRequest`)
//   lúc khởi động; hai cổng này là thông điệp của Studio, không thuộc hợp đồng. Policy chạy trên bridge (C13) nạp
//   bằng `RuntimeRemotePolicyApi` ở cuối file, là chỗ duy nhất URL bridge và khoá chia sẻ đi qua RPC.
// - Mọi action của policy đi qua lớp an toàn như lệnh từ leader (giới hạn bước, kẹp biên, watchdog, quá nhiệt).
//   Không có tham số nào ở đây tắt hay nới lớp an toàn. Dừng bằng `stop()`, dừng khẩn bằng `estop()` của
//   `RuntimeApi`; `estop()` không chờ policy, không chờ camera.
// - Một cổng policy chỉ nạp một model: `unloadPolicy` xong thì main trao cổng mới trước lần `loadPolicy` kế tiếp.

/** Model cần nạp: repo trên Hub và mã commit. Tên nhánh hay tag bị từ chối. */
export interface PolicyLoadRequest {
  /** `<namespace>/<tên>` trên Hub. */
  readonly repo: string;
  /** Mã commit 40 ký tự hex. */
  readonly revision: string;
}

/** Pha nạp policy: chưa có, ba pha của cổng policy, đã sẵn sàng, nạp lỗi. */
export type PolicyLoadPhase = 'empty' | 'session' | 'warmup' | 'self_test' | 'ready' | 'failed';

/**
 * Nơi policy chạy: model từ Hub chạy trong trình duyệt, hoặc bridge (C13). `url` của bridge không mang bí mật
 * (`BridgeUrl` cấm user, query, fragment) nên hiện được trên UI; khoá và token không bao giờ có ở đây.
 */
export type PolicySource =
  { readonly kind: 'hub' } | { readonly kind: 'bridge'; readonly url: string };

/** Trạng thái policy trong control.worker, gửi cho UI. Không chứa khoá hay token ở bất kỳ trường nào. */
export interface PolicyStatus {
  readonly phase: PolicyLoadPhase;
  /** Đồng hồ chung (`performance.timeOrigin + performance.now()`, ms). */
  readonly t: number;
  /** `null` khi `empty` và khi nguồn là bridge. */
  readonly repo: string | null;
  /** `null` khi `empty` và khi nguồn là bridge. */
  readonly revision: string | null;
  /** Nguồn của policy đang nạp hoặc đã nạp. Vắng nghĩa là `hub` (bản cài trước khi có bridge), hoặc `empty`. */
  readonly source?: PolicySource;
  /** Có khi `ready`. */
  readonly spec?: PolicySpec;
  /** Có khi `ready` và policy tự đo được (model chạy trong trình duyệt); bridge thì vắng. */
  readonly selfTest?: PolicySelfTest;
  /** Có khi `failed`; mã `policy.*`. */
  readonly error?: ContractError;
}

/** Pha của một lượt rollout: giữ vị trí chờ cụm đầu, đang chạy theo hàng đợi, đã đóng. */
export type RolloutPhase = 'priming' | 'running' | 'closed';

/** Trạng thái một lượt rollout: hàng đợi action và policy. */
export interface RolloutStatus {
  readonly phase: RolloutPhase;
  /** Đồng hồ chung (ms). */
  readonly t: number;
  /** Tick rollout gần nhất, tính theo thời gian từ tick đầu. */
  readonly tick: number;
  /** Số bước còn trong hàng đợi sau tick gần nhất. */
  readonly queue: number;
  /** Số bước nhỏ nhất ở đầu một tick kể từ cụm đầu; `null` khi chưa có cụm. */
  readonly minQueue: number | null;
  /** Số tick hàng đợi cạn kể từ cụm đầu. */
  readonly starvedTicks: number;
  /** Số tick đã trả action từ hàng đợi. */
  readonly actionTicks: number;
  /** Số tick giữ vị trí lúc chờ cụm đầu. */
  readonly primingTicks: number;
  readonly lowWaterSteps: number;
  readonly inferences: number;
  readonly chunks: number;
  /** Bước bị bỏ vì cụm tới muộn. */
  readonly droppedSteps: number;
  /** Cụm tới quá muộn, không còn bước nào dùng được. */
  readonly staleChunks: number;
  readonly failures: number;
  /** p95 thời gian một lần xin cụm (lấy ảnh + suy luận, ms). */
  readonly inferP95Ms: number | null;
  readonly lastError: ContractError | null;
}

/** Sự kiện của phần rollout, phát cùng kênh với `RuntimeEvents`. */
export type RuntimeRolloutEvents = {
  /** Khi `phase` nạp đổi. */
  readonly 'runtime.policy': PolicyStatus;
  /** Khi `phase` đổi, và tối đa 2 Hz lúc `priming` hoặc `running`; một sự kiện cuối khi `closed`. */
  readonly 'runtime.rollout': RolloutStatus;
};

/** Phần rollout của control.worker; UI gọi qua RPC (C6) cùng kênh với `RuntimeApi`. */
export interface RuntimeRolloutApi {
  /**
   * Nạp policy qua cổng policy; chỉ khi `idle` (khác: `runtime.invalid_state`). `revision` không phải 40 ký tự
   * hex: `runtime.invalid_argument`. Chưa có cổng policy: `policy.not_loaded`. Model chưa có trong cache:
   * `policy.load_failed`, `detail.reason = 'not_cached'`. Đang nạp, hoặc đã nạp model khác: `policy.busy`; cùng
   * repo và commit thì trả lại trạng thái cũ. Không chạm thiết bị.
   */
  loadPolicy(p: PolicyLoadRequest): Promise<PolicyStatus>;
  /** Giải phóng policy (huỷ cả lần nạp đang chạy), về `empty`. Đang `rollout`: `runtime.busy`. Gọi thừa không lỗi. */
  unloadPolicy(): Promise<void>;
  getPolicy(): Promise<PolicyStatus>;
  /**
   * `idle` → `rollout` qua đúng đường của `startTeleop` (kiểm nhiệt, `configure`, điểm tựa giới hạn bước), tần số
   * lấy từ `PolicySpec.fps`. Khác `idle`: `runtime.invalid_state`. Policy chưa `ready`: `policy.not_loaded`.
   * Chữ ký không hợp follower (tên khớp, fps): `policy.unsupported_model`. `PolicySpec.needsTask` mà thiếu `task`:
   * `runtime.invalid_argument`. Policy cần camera mà chưa có cổng camera hoặc camera chưa `streaming`:
   * `camera.disconnected`. Bị từ chối thì không chạm thiết bị.
   */
  startRollout(p: { readonly task?: string }): Promise<RolloutStatus>;
  /** Lượt đang chạy, hoặc lượt gần nhất (pha `closed`); chưa rollout lần nào thì `null`. */
  getRollout(): Promise<RolloutStatus | null>;
}

// ---------- Policy chạy trên bridge (C5 rollout, phần thêm; giao thức C13) ----------
// Tách khỏi `RuntimeRolloutApi` cùng lý do `RuntimeRolloutApi` tách khỏi `RuntimeApi`: bản cài và bản giả sẵn có
// không phải đổi. control.worker nối được bridge thì phục vụ
// `MethodMapOf<RuntimeApi & RuntimeRolloutApi & RuntimeRemotePolicyApi>`. Sau khi nạp, mọi thứ dùng chung với
// policy từ Hub: `getPolicy`, `unloadPolicy`, `startRollout`, `stop`, `estop`, sự kiện `runtime.policy` và
// `runtime.rollout`, cùng lớp an toàn.
// - WebSocket do control.worker mở (`RemotePolicyRuntime`), không cần cổng policy. Khoá đi một chiều main →
//   control.worker qua `postMessage` trong đúng lời gọi này rồi chỉ nằm trong bộ nhớ; token phiên do bridge cấp
//   nằm trong control.worker, không đi ngược về main. Không có lời gọi nào trả khoá hay token.
// - Khoá và token không vào URL, storage (`localStorage`, `sessionStorage`, IndexedDB, Cache Storage), log,
//   `ContractError.message`/`detail`, `PolicyStatus` hay sự kiện. Lớp RPC (C6) và mọi lớp ghi vết không ghi tham
//   số của `loadRemotePolicy`; bên gọi bỏ tham chiếu tới khoá ngay khi lời gọi trả về.
// - Mất kết nối hoặc bridge từ chối xác thực lúc đang `rollout`: dừng ngay như C11 `onConnectionChange` quy định,
//   không chạy nốt hàng đợi.

/** Xác thực với bridge: khoá chia sẻ do lab đặt khi chạy bridge (C13 `BridgeHelloKey`). */
export interface BridgeCredentials {
  /** Khoá chia sẻ, ít nhất `BRIDGE_MIN_KEY_LENGTH` ký tự. Chỉ nằm trong bộ nhớ. */
  readonly key: string;
}

/** Bridge cần nối: URL và khoá. Không có tham số nào tắt hay nới lớp an toàn, không có tuỳ chọn mã hoá ảnh. */
export interface RemotePolicyLoadRequest {
  readonly url: BridgeUrl;
  readonly credentials: BridgeCredentials;
}

/** Phần nạp policy qua bridge của control.worker; UI gọi qua RPC (C6) cùng kênh với `RuntimeRolloutApi`. */
export interface RuntimeRemotePolicyApi {
  /**
   * Nối bridge, xác thực bằng khoá và lấy chữ ký policy; chỉ khi `idle` (khác: `runtime.invalid_state`). Pha
   * `session` trong lúc nối, rồi `ready` (không có `warmup`, `self_test`) hoặc `failed`; `PolicyStatus.source` là
   * `{ kind: 'bridge', url }`, `repo` và `revision` là `null`.
   * - `url` không đúng `BridgeUrl` khi kiểm lúc chạy (scheme, host `ws://` ngoài `BRIDGE_LOCAL_HOSTS`, thiếu
   *   cổng, có user, query hay fragment, sai đường dẫn): `runtime.invalid_argument`, `detail.field = 'url'`;
   *   không mở kết nối nào.
   * - `credentials.key` không phải chuỗi hoặc ngắn hơn `BRIDGE_MIN_KEY_LENGTH`: `runtime.invalid_argument`,
   *   `detail.field = 'credentials'`; không mở kết nối nào.
   * - Đang nạp hoặc đã nạp một policy, bất kể nguồn và URL: `policy.busy` (gọi `unloadPolicy` trước). Không có
   *   lối trả lại trạng thái cũ như `loadPolicy`, vì runtime không giữ khoá để so.
   * - Bridge từ chối khoá: `policy.unauthorized`, không tự thử lại. Không nối được, quá hạn, sai giao thức,
   *   host bị `connect-src` chặn: `policy.load_failed` kèm `detail.reason`.
   * Không chạm thiết bị. `unloadPolicy` đóng kết nối và xoá token.
   */
  loadRemotePolicy(p: RemotePolicyLoadRequest): Promise<PolicyStatus>;
}

// ---------- Thiết bị có calibration định dạng riêng (C5, phần thêm; PLAN 3.15 mục C.4) ----------
// Tách khỏi `RuntimeApi` như `RuntimeRolloutApi`: bản cài và bản giả sẵn có không phải đổi. control.worker có tay
// kiểu này thì phục vụ thêm `MethodMapOf<RuntimeDeviceApi>` cùng kênh. Studio đọc khớp, giới hạn, servo phụ qua
// `describeArm`, không nhập `@faibotic/hal`.
// - `ArmInfo.calibrated` đúng khi tay có calibration đang dùng thuộc một trong hai loại: file LeRobot
//   (`useCalibration`, `applyCalibration`, `finishCalibration`) hoặc `DeviceCalibrationDoc` (hai hàm dưới đây).
// - Gọi nhầm loại (hàm LeRobot với tay có `calibrationFormat`, hay hàm dưới đây với tay kiểu LeRobot):
//   `runtime.invalid_argument`, `detail.field = 'calibration'`.

/** Mô tả một tay đang kết nối, lấy từ plugin; JSON thuần. */
export interface ArmDescription {
  readonly role: ArmRole;
  /** `ArmPlugin.type`. */
  readonly type: string;
  /** `ArmPlugin.joints`, đúng thứ tự của plugin (cũng là thứ tự đặc trưng `<khớp>.pos`). */
  readonly joints: readonly JointSpec[];
  /** `ArmPlugin.auxServos`; plugin không khai thì mảng rỗng. */
  readonly auxServos: readonly ServoRef[];
  readonly capabilities: ArmCapabilities;
}

/** Phần thiết bị có calibration định dạng riêng của control.worker; UI gọi qua RPC (C6) cùng kênh với `RuntimeApi`. */
export interface RuntimeDeviceApi {
  /** Mô tả tay đang kết nối ở vai trò này, lấy từ plugin; chưa kết nối: `null`. Không chạm thiết bị. */
  describeArm(role: ArmRole): Promise<ArmDescription | null>;
  /**
   * Kết thúc quy trình calibrate bằng `CalibrationProcedure.finishDevice` (không ghi EEPROM), dùng luôn bản này
   * để quy đổi, trả bản đó; phiên về `idle`. Số đo sai: `hal.calibration_invalid`, phiên calibrate vẫn còn (như
   * `finishCalibration`). Không đang calibrate tay này: `runtime.invalid_state`.
   */
  finishDeviceCalibration(role: ArmRole): Promise<DeviceCalibrationDoc>;
  /**
   * Dùng một calibration (thường là file trên máy) để quy đổi qua `ArmDevice.useDeviceCalibration`, không ghi
   * EEPROM. Runtime kiểm trước, không chạm thiết bị: tay kiểu LeRobot (không có `calibrationFormat`), hoặc
   * `calibration.format` khác `calibrationFormat`, hoặc `calibration.robotType` khác loại tay: `runtime.invalid_argument`
   * với `detail.field = 'calibration'`. HAL ném `hal.calibration_invalid` (số sai) thì runtime cũng trả
   * `runtime.invalid_argument`, `detail.field = 'calibration'`. Lệch thiết bị: `hal.calibration_mismatch`. Mọi
   * trường hợp lỗi: bản đang dùng giữ nguyên. Đang có phiên điều khiển: `runtime.busy`; đang calibrate tay này:
   * `runtime.invalid_state`.
   */
  useDeviceCalibration(p: {
    readonly role: ArmRole;
    readonly calibration: DeviceCalibrationDoc;
  }): Promise<void>;
  /** Calibration định dạng riêng đang dùng của tay này; chưa có: `null`. Không chạm thiết bị. */
  getDeviceCalibration(role: ArmRole): Promise<DeviceCalibrationDoc | null>;
}

// ---------- Nguồn lệnh từ UI: khớp tay, đế, lift (C5, phần thêm; bản gọn) ----------
// Tách khỏi `RuntimeApi` như `RuntimeDeviceApi`: bản cài và bản giả sẵn có không phải đổi. control.worker phục vụ
// thêm `MethodMapOf<RuntimeMotionApi>` cùng kênh. Mặc định của bản gọn là không có leader: tay lái bằng jog từ bàn
// phím hoặc gamepad qua đúng đường này.
// - Chỉ lái khớp follower nằm trong `JointMap.motion` của phiên teleop hoặc ghi đang chạy. Ngoài phiên đó lệnh bị
//   bỏ (`accepted: false`), không lỗi.
// - Jog khớp tay: runtime cộng tốc độ jog vào đích của khớp mỗi tick, rồi cho đích đi qua kẹp giới hạn mềm, bước tối
//   đa mỗi tick và watchdog như lệnh từ leader. Không có tham số nào ở đây nới lớp an toàn.
// - Không có lệnh hợp lệ trong hạn watchdog nguồn (`base.watchdogMs`, vắng là 250 ms): đế về 0 qua dốc phanh
//   (`hal.base_watchdog`), khớp jog giữ đích hiện tại. Watchdog 200 ms của vòng nóng vẫn áp; khi nó cắt thì đế cũng
//   về 0.
// - Lift: lệnh là tốc độ mong muốn; runtime đổi thành đích tuyệt đối, kẹp theo `lift.minMm`/`maxMm`, không vượt
//   độ cao đọc quá `lift.maxLeadMm`, bước mỗi tick ≤ `lift.stepMmPerTick`. Lift chưa về gốc: `hal.lift_not_homed`.
// - Sau dừng khẩn hoặc `reset`, đế, lift và khớp jog không chạy lại cho tới khi mọi nguồn đã nhả. "Mọi nguồn" là
//   các nguồn đang giữ deadman tại lúc dừng khẩn. Một nguồn coi như đã nhả khi runtime nhận từ nó `deadman: false`
//   SAU lúc dừng khẩn, hoặc lệnh giữ cuối của nó đã hết hạn (nguồn mất mà không gửi `false` không làm kẹt). Lệnh giữ
//   bị bỏ trong lúc chờ nhả trả `accepted: false` với mã `runtime.motion_locked`.
// - Thời hạn: lệnh có hiệu lực tới min(lúc worker nhận + watchdog nguồn, `t` + `ttlMs`), đo bằng đồng hồ đơn điệu
//   của worker. `|t − lúc nhận| > watchdog nguồn` (đồng hồ lệch, `t` ở tương lai): bỏ như hết hạn.
// - Xung đột: chỉ khi hai nguồn cùng giữ deadman và cùng có lệnh khác 0 (sau vùng chết của gamepad do UI áp) cho
//   cùng nhóm (đế, lift hoặc cùng một khớp jog); khi đó dừng nhóm đó, `baseLocked = 'conflict'` nếu là đế.
// - Lift chưa về gốc hoặc đang về gốc: độ cao đọc không tin được, đế khoá (`baseLocked = 'lift_not_homed'`); không
//   chọn trần theo số đọc. Trần theo độ cao dùng max(độ cao đọc, đích lift); số đọc cũ hơn watchdog nguồn coi như
//   chưa đọc được (`lift_height`). Trần hạ khi lift lên mà đế đang nhanh hơn trần mới: giảm về trần với gia tốc
//   `linearAccel`/`angularAccel` của mức mới, không cắt bậc.
// - Policy và các đường action (leader, replay, rollout): khoá `.vel` và `.height_mm` trong action bị bỏ; chỉ
//   `setMotionCommand` đưa lệnh đế và lift vào. Trong phiên `rollout` mọi `setMotionCommand` bị bỏ và
//   `baseLocked = 'policy'`. Nhãn `source` do bên gọi khai; cổng RPC của `RuntimeMotionApi` chỉ trao cho Studio UI.

/** Nguồn lệnh chuyển động. `policy`: runtime luôn ép đế 0 và lift giữ, bất kể giá trị (bỏ ràng buộc cần ADR). */
export type MotionSource = 'keyboard' | 'gamepad' | 'policy';

/** Vận tốc thân đế mong muốn theo quy ước LeKiwi. */
export interface BaseVelocity {
  /** m/s, tiến là dương. */
  readonly x: number;
  /** m/s, sang trái là dương. */
  readonly y: number;
  /** độ/s, quay trái là dương. */
  readonly theta: number;
}

/**
 * Một lệnh từ UI. UI gửi lại định kỳ (đề xuất 50 ms) khi phím hoặc nút deadman còn giữ; nhả phím, mất tiêu điểm,
 * tab ẩn, rút gamepad thì gửi ngay một lệnh `deadman: false`.
 */
export interface MotionCommand {
  readonly source: MotionSource;
  /**
   * Số thứ tự, số nguyên an toàn ≥ 0 (`Number.isSafeInteger`), tăng nghiêm ngặt theo từng nguồn trong vòng đời
   * control.worker. Cũ hoặc trùng: bỏ. UI khởi bộ đếm từ `MotionStatus.lastSeq` của nguồn (sau HMR, mở lại tab).
   */
  readonly seq: number;
  /** Mốc gửi, `performance.timeOrigin + performance.now()` (ms). */
  readonly t: number;
  /** Hạn sống tính từ `t`, ms; > 0 và ≤ watchdog của đế. Quá hạn khi tới worker: bỏ. */
  readonly ttlMs: number;
  /** Phím lệnh hoặc nút deadman đang giữ. `false`: lệnh dừng, mọi giá trị coi như 0. */
  readonly deadman: boolean;
  /** Vắng: 0. Bị kẹp theo trần `capabilities.base` ở độ cao lift hiện tại, co cùng tỉ lệ cả ba thành phần. */
  readonly base?: BaseVelocity;
  /** Tốc độ nâng (dương) hoặc hạ, mm/s. Vắng: giữ độ cao. */
  readonly liftMmPerS?: number;
  /**
   * Jog khớp tay vị trí: tốc độ theo khoá đầy đủ (`<khớp>.pos`), đơn vị khớp mỗi giây (độ/s, hoặc %/s với kẹp).
   * Khoá không nằm trong `JointMap.motion`, khớp vận tốc hay lift: `runtime.invalid_argument`. Vắng khoá: khớp đó
   * giữ đích. Nguồn `policy` không jog được (bỏ qua).
   */
  readonly joints?: Readonly<Record<string, number>>;
}

/** Kết quả nhận một lệnh. */
export interface MotionAck {
  readonly accepted: boolean;
  /** Có khi bị bỏ vì cũ, hết hạn hoặc xung đột nguồn. */
  readonly code?:
    'runtime.motion_source_stale' | 'runtime.motion_source_conflict' | 'runtime.motion_locked';
}

/** Bảng phím của bàn phím Studio (giá trị `KeyboardEvent.key`, chữ thường). Một bảng duy nhất, theo LeKiwi. */
export interface MotionKeymap {
  readonly forward: string;
  readonly backward: string;
  readonly left: string;
  readonly right: string;
  readonly rotateLeft: string;
  readonly rotateRight: string;
  readonly speedUp: string;
  readonly speedDown: string;
  readonly liftUp: string;
  readonly liftDown: string;
}

/** Bảng phím mặc định (LeKiwi; không có phím thoát). */
export const DEFAULT_MOTION_KEYMAP: MotionKeymap = {
  forward: 'w',
  backward: 's',
  left: 'a',
  right: 'd',
  rotateLeft: 'z',
  rotateRight: 'x',
  speedUp: 'r',
  speedDown: 'f',
  liftUp: 'u',
  liftDown: 'j',
};

/** Một mức tốc độ; luôn bị kẹp bởi trần `capabilities.base`. */
export interface MotionSpeedLevel {
  readonly linearMps: number;
  readonly angularDps: number;
}

/** Một phím jog: giữ phím thì khớp đi theo chiều `direction` với tốc độ `MotionConfig.jogUnitsPerS`. */
export interface JogBinding {
  /** Giá trị `KeyboardEvent.key`, chữ thường; không trùng phím của `MotionKeymap` hay phím jog khác. */
  readonly key: string;
  /** Khoá đầy đủ của khớp, ví dụ `'arm_left_elbow_flex.pos'`. */
  readonly joint: string;
  readonly direction: 1 | -1;
}

/** Cấu hình nguồn lệnh UI. */
export interface MotionConfig {
  /** Phím trùng nhau: `runtime.invalid_argument`. */
  readonly keymap: MotionKeymap;
  /** Tăng dần, ít nhất một mức (đề xuất 0,1/0,2/0,3 m/s và 30/60/90 độ/s). */
  readonly speedLevels: readonly [MotionSpeedLevel, ...MotionSpeedLevel[]];
  /** Tốc độ lift khi giữ phím nâng/hạ, mm/s (đề xuất 150). */
  readonly liftMmPerS: number;
  /** Chu kỳ UI gửi lại lệnh khi còn giữ phím, ms (đề xuất 50); ≤ một phần ba watchdog nguồn (vắng `base`: 250 ms). */
  readonly resendMs: number;
  /** Phím jog khớp tay. Vắng: không jog bằng bàn phím (gamepad vẫn gửi `MotionCommand.joints`). */
  readonly jog?: readonly JogBinding[];
  /**
   * Tốc độ jog, đơn vị khớp mỗi giây; luôn bị bước tối đa mỗi tick của lớp an toàn chặn trên. Bắt buộc khi có
   * `jog` (thiếu: `runtime.invalid_argument`).
   */
  readonly jogUnitsPerS?: number;
}

/** Trạng thái nguồn lệnh, gửi cho UI. */
export interface MotionStatus {
  /** Đồng hồ chung (ms). */
  readonly t: number;
  /**
   * Đế khoá và lý do: `no_base` (plugin không khai `base`), `estop_release` (chờ nhả sau dừng khẩn/`reset`),
   * `policy`, `lift_height` (độ cao ngoài bảng trần, chưa đọc được hoặc số đọc cũ), `lift_not_homed` (lift chưa về
   * gốc hoặc đang về gốc), `conflict` (hai nguồn xung đột), `watchdog` (hết hạn lệnh, đang phanh).
   */
  readonly baseLocked:
    | false
    | 'no_base'
    | 'estop_release'
    | 'policy'
    | 'lift_height'
    | 'lift_not_homed'
    | 'conflict'
    | 'watchdog';
  /** `seq` lớn nhất đã nhận theo từng nguồn trong vòng đời control.worker. */
  readonly lastSeq?: Readonly<Partial<Record<MotionSource, number>>>;
  /** Lift: không có, khoá (thiếu `capabilities.lift`), chưa về gốc, đang về gốc, sẵn sàng. */
  readonly lift: 'none' | 'locked' | 'not_homed' | 'homing' | 'ready';
  /** Nguồn đang lái; `null` khi không nguồn nào giữ deadman. */
  readonly activeSource: MotionSource | null;
  /** Khoá khớp tay đang jog (tốc độ khác 0). */
  readonly jogging: readonly string[];
  /** Trần đang áp ở độ cao lift hiện tại; `null` khi đế khoá. */
  readonly ceiling: MotionSpeedLevel | null;
  readonly lastError?: ContractError;
}

/** Sự kiện của nguồn lệnh, phát cùng kênh với `RuntimeEvents`. */
export type RuntimeMotionEvents = {
  /** Khi trường nào của `MotionStatus` (trừ `t`) đổi. */
  readonly 'runtime.motion': MotionStatus;
};

/** Phần nguồn lệnh đế và lift của control.worker; UI gọi qua RPC (C6) cùng kênh với `RuntimeApi`. */
export interface RuntimeMotionApi {
  /**
   * Nhận một lệnh. Không ném vì lệnh cũ, hết hạn hay xung đột (trả `accepted: false` kèm mã, phát `runtime.error`
   * với cùng mã khi xung đột). Số không hữu hạn, `seq` không phải số nguyên ≥ 0, `ttlMs` ngoài miền:
   * `runtime.invalid_argument`, lệnh dừng như `deadman: false`. Hai nguồn cùng giữ deadman với lệnh khác nhau: dừng
   * đế, `runtime.motion_source_conflict`; chỉ một nguồn giữ: lấy nguồn giữ gần nhất.
   */
  setMotionCommand(c: MotionCommand): Promise<MotionAck>;
  /** Đặt cấu hình nguồn lệnh; sai: `runtime.invalid_argument`, cấu hình cũ giữ nguyên. Không chạm thiết bị. */
  setMotionConfig(c: MotionConfig): Promise<void>;
  getMotionConfig(): Promise<MotionConfig>;
  getMotion(): Promise<MotionStatus>;
  /**
   * Về gốc lift của follower; chỉ khi `idle` hoặc `teleop` (khác: `runtime.invalid_state`). Không khai `lift`:
   * `runtime.invalid_argument`. Hết `lift.homingTimeoutMs`: `hal.lift_homing_timeout`, lift tắt torque, trạng thái
   * `not_homed`. Sau fault, dừng khẩn, mất nguồn, ngắt kết nối: lift về `not_homed`.
   */
  homeLift(): Promise<void>;
}

// ---------- Leader thứ hai (C5, phần thêm; gói hai leader của bản gọn) ----------
// Chỉ thêm, giữ `ArmRole` và CONTRACTS_VERSION 2: leader thứ nhất vẫn là vai trò `leader` của `RuntimeApi`; leader thứ
// hai đi qua API riêng này, và dòng ghép chọn leader bằng `JointMapRule.leaderArm`. control.worker hỗ trợ hai leader
// thì phục vụ thêm `MethodMapOf<RuntimeSecondLeaderApi>` cùng kênh.
// - Calibrate leader thứ hai bằng đường của vai trò `leader` (nối vào vai trò đó, calibrate, lưu file), rồi nối lại
//   qua `connectSecondLeader` kèm file; không có quy trình calibrate riêng cho leader thứ hai.
// - Leader thứ hai không bao giờ bật torque. Dừng khẩn, ngắt và `reset` của runtime gồm cả leader thứ hai.
// - Một leader lái cả hai tay (trái, phải, đối xứng) vẫn dùng bảng cũ, không cần API này.

/** Yêu cầu nối leader thứ hai; luôn kèm calibration (dùng như `useCalibration`, không ghi gì xuống servo). */
export interface SecondLeaderConnectRequest {
  /** Loại plugin, ví dụ `'so101_leader'`; phải trùng loại leader thứ nhất nếu đã nối. */
  readonly type: string;
  readonly buses: ArmConnectRequest['buses'];
  /** Lệch servo: `hal.calibration_mismatch`, không nối. */
  readonly calibration: LeRobotCalibration;
}

/** Sự kiện của leader thứ hai, phát cùng kênh với `RuntimeEvents`. */
export type RuntimeSecondLeaderEvents = {
  /** Như `runtime.joints` của vai trò `leader`, cho leader thứ hai. */
  readonly 'runtime.second_leader.joints': {
    readonly t: number;
    readonly values: Readonly<Record<string, number>>;
  };
};

/** Phần leader thứ hai của control.worker; UI gọi qua RPC (C6) cùng kênh với `RuntimeApi`. */
export interface RuntimeSecondLeaderApi {
  /** Chỉ khi `idle` (khác: `runtime.invalid_state`). Đã có leader thứ hai: `runtime.busy`. `ArmInfo.role` là `'leader'`. */
  connectSecondLeader(req: SecondLeaderConnectRequest): Promise<ArmInfo>;
  /** Đang có phiên dùng leader thứ hai: `runtime.busy`. Chưa nối: không lỗi. */
  disconnectSecondLeader(): Promise<void>;
  /** Chưa nối: `null`. */
  getSecondLeader(): Promise<ArmInfo | null>;
  diagnoseSecondLeader(): Promise<readonly Diagnostic[]>;
}
