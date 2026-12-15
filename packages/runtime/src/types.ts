// SPDX-License-Identifier: Apache-2.0
// Kiểu nội bộ của runtime; thiết bị và plugin dùng thẳng C4.
import type {
  ArmConnectRequest,
  ArmPlugin,
  CameraConfig,
  ConnectContext,
  DatasetMeta,
  JointSpec,
  LeRobotCalibration,
  Normalizer,
  RangeSample,
  RecordLinkFromRecorder,
  RecordLinkPort,
  RecordLinkToRecorder,
  RuntimeEvents,
  RuntimeMotionEvents,
  RuntimeSecondLeaderEvents,
} from '@faibotic/contracts';
import type { Clock } from './clock.ts';
import type { RolloutImageSource } from './rollout/controller.ts';
import type { PolicyOpener, RolloutEmit } from './rollout/policy-host.ts';

/** Biên độ đang ghi ở bước `record_range` theo motor (C4 `RangeSample`), đúng phần `motors` của sự kiện C5. */
export type RangeMotors = Readonly<Record<string, RangeSample>>;

/** Gửi một sự kiện C5 sang UI. */
export type RuntimeEmit = <K extends keyof RuntimeEvents>(
  event: K,
  payload: RuntimeEvents[K],
) => void;

/** Những gì vòng lặp biết ở cuối một tick, để phiên `record` dựng đúng một mẫu. */
export interface RecordTickSample {
  readonly tick: number;
  /** `timeOrigin + now()` lúc tick bắt đầu (ms), cùng giá trị với mốc đầu tick. */
  readonly t: number;
  /** Số đọc follower của tick; `null` khi lần đọc mất gói. */
  readonly present: Readonly<Record<string, number>> | null;
  /** Số đọc follower thành công gần nhất (kể cả lúc vào phiên). */
  readonly lastPresent: Readonly<Record<string, number>> | null;
  /** Tick này có gửi lệnh mới tới follower không. */
  readonly sent: boolean;
  /** Goal cuối đã gửi (sau lớp an toàn), theo khoá `<motor>.pos`. */
  readonly goal: Readonly<Record<string, number>>;
}

/** Nơi nhận của phiên `record` trong vòng lặp; gọi đồng bộ, không `await`. */
export interface RecordTap {
  /** Đầu tick, trước mọi IO bus. */
  tick(tick: number, t: number): void;
  /** Cuối tick. */
  sample(s: RecordTickSample): void;
}

/** Đầu runtime của cổng ghi (C5 `record-link`). */
export type RuntimeRecordPort = RecordLinkPort<RecordLinkToRecorder, RecordLinkFromRecorder>;

/** Dựng `DatasetMeta` (tên đặc trưng kiểu LeRobot) từ follower và camera; điểm ghép control.worker cài. */
export type DatasetMetaBuilder = (p: {
  readonly repoId: string;
  readonly fps: number;
  readonly follower: ArmPlugin;
  readonly cameras: readonly CameraConfig[];
}) => DatasetMeta;

/** Nguồn lệnh của phiên `rollout` (policy); trả `null` khi chưa có lệnh mới. */
export type ActionSource = (obs: {
  readonly index: number;
  readonly t: number;
  readonly follower: Readonly<Record<string, number>> | null;
}) => Promise<Record<string, number> | null> | Record<string, number> | null;

/** Tuỳ chọn vòng lặp và đo. */
export interface RuntimeOptions {
  /** Độ dài cửa sổ đo cho `runtime.tick` (ms), mặc định 1000. */
  readonly statsWindowMs?: number;
  /** Ngưỡng jitter p95 (ms) coi là bị bóp nhịp, mặc định 5. */
  readonly jitterLimitMs?: number;
  /** Bước nhảy giữa hai tick (ms) coi là bị bóp nhịp, mặc định 3 chu kỳ. */
  readonly jumpLimitMs?: number;
  /** Thời hạn mỗi thao tác bus trong tick (ms), mặc định `ArmCapabilities.hotIoTimeoutMs + 3`: thao tác bus xong trước khi tick bỏ cuộc. */
  readonly ioTimeoutMs?: number;
  /**
   * Hạn giữ vị trí sau fault (ms), mặc định 3000: follower giữ goal với torque bật để người dùng kịp đỡ
   * tay; hết hạn mà chưa `reset` thì tắt torque follower.
   */
  readonly faultHoldMs?: number;
  /** Hạn mở cổng và kết nối plugin (ms), mặc định 5000. */
  readonly connectTimeoutMs?: number;
  /** Thời hạn mỗi thao tác thiết bị ngoài vòng lặp (ms): đọc/ghi calibration, torque, chẩn đoán. Mặc định 2000. */
  readonly opTimeoutMs?: number;
  /** Hạn tắt torque mỗi tay khi dừng khẩn (ms), mặc định 200. */
  readonly estopTimeoutMs?: number;
  /** Thời hạn mỗi lần hỏi policy trong phiên `rollout` (ms), mặc định 0,45 chu kỳ. */
  readonly sourceTimeoutMs?: number;
  /** Tần số tối đa của `runtime.joints` và `runtime.calibration.range`, mặc định 30. */
  readonly uiHz?: number;
  /** Hạn chờ recorder xác nhận `open` (ms), mặc định 5000. */
  readonly recorderOpenTimeoutMs?: number;
  /** Recorder im quá hạn này (ms) lúc `record` hoặc đang chờ xác nhận: `runtime.recorder_unavailable`. Mặc định 1000. */
  readonly recorderSilenceMs?: number;
}

/** Phụ thuộc tiêm vào runtime; điểm ghép control.worker (`src/worker/`) dựng các phần thật. */
export interface RuntimeDeps {
  readonly clock: Clock;
  /** Tra plugin theo `type`. */
  readonly plugins: Readonly<Record<string, ArmPlugin>>;
  /** Mở transport cho mọi bus của yêu cầu kết nối (WebSerial thật hoặc bus ảo). */
  openTransports(req: ArmConnectRequest): Promise<ConnectContext>;
  readonly emit: RuntimeEmit;
  /** Dựng `Normalizer` (C3) từ calibration, để suy biên kẹp theo đơn vị LeRobot. Điểm ghép control.worker nối bản LeRobot. */
  readonly createNormalizer: (
    calibration: LeRobotCalibration,
    joints: readonly JointSpec[],
  ) => Normalizer;
  readonly options?: RuntimeOptions;
  /** Cổng ghi tới recorder.worker; không có thì `openDataset` báo `runtime.recorder_unavailable`. */
  readonly recordLink?: RuntimeRecordPort;
  /** Dựng `DatasetMeta` cho `openDataset`; không có thì `runtime.recorder_unavailable`. */
  readonly datasetMeta?: DatasetMetaBuilder;
  /** Phát `runtime.policy`, `runtime.rollout` (C5 rollout); không có thì không phát (vẫn đọc được qua `get*`). */
  readonly emitRollout?: RolloutEmit;
  /** Opener của cổng policy lúc khởi động; đổi sau bằng `attachPolicy`. */
  readonly policyOpener?: PolicyOpener;
  /** Nguồn ảnh trên cổng camera lúc khởi động; đổi sau bằng `attachCamera`. */
  readonly cameraImages?: RolloutImageSource;
  /** Phát `runtime.motion` (C5 `RuntimeMotionApi`); không có thì không phát (vẫn đọc được qua `getMotion`). */
  readonly emitMotion?: <K extends keyof RuntimeMotionEvents>(
    event: K,
    payload: RuntimeMotionEvents[K],
  ) => void;
  /** Phát `runtime.second_leader.joints` (C5 `RuntimeSecondLeaderApi`); không có thì không phát. */
  readonly emitSecondLeader?: <K extends keyof RuntimeSecondLeaderEvents>(
    event: K,
    payload: RuntimeSecondLeaderEvents[K],
  ) => void;
}
