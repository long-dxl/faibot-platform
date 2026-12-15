// SPDX-License-Identifier: Apache-2.0
// Trạng thái Platform ở main thread: một client RPC tới control.worker, gom sự kiện C5 thành một bản chụp
// bất biến để React đọc qua `useSyncExternalStore`. Màn hình chỉ đọc bản chụp và gọi `call`.
import type {
  ArmDescription,
  ArmInfo,
  ArmRole,
  DeviceCalibrationDoc,
  PolicyLoadRequest,
  DatasetRecovery,
  DatasetSummary,
  PolicyStatus,
  RolloutStatus,
  CameraConfig,
  ContractError,
  DatasetHandle,
  ErrorCode,
  LeRobotCalibration,
  MotionStatus,
  RuntimeEvents,
  StorageStatus,
  TickStats,
  UploadFile,
} from '@faibotic/contracts';
import {
  CalibrationStore,
  decideOnConnect,
  type CalibrationSpec,
  type ConnectCalibration,
} from '../calibration/store.ts';
import { DeviceCalibrationStore } from '../calibration/device-store.ts';
import {
  LEADER_TYPE,
  connectBuses,
  connectType,
  isDeviceFormat,
  lerobotServoNames,
  servoRows,
} from './robots.ts';
import { isM1Lite, M1_LITE_TYPE, stationOf } from './m1lite.ts';
import { errorText } from '../i18n/errors.vi.ts';
import { ROLE_ID, SECOND_LEADER_ID } from '../i18n/ui.vi.ts';
import type { ControlClient } from './control-client.ts';
import { holdOf, type FaultHold } from './fault-hold.ts';
import { RpcError, toContractError } from './rpc-error.ts';
import { MOTORS } from './motors.ts';
import type { RecordStatus } from './record.ts';
import {
  applyStatus,
  EMPTY_LOG,
  finalizedDataset,
  openedDataset,
  resumedDataset,
  removedDataset,
  uploadChanged,
  type RecordLog,
  type RepoVisibility,
} from './record-log.ts';
import {
  applyServo,
  applySession,
  beforeStart,
  NO_SERVO_WARNINGS,
  type ServoWarnings,
} from './servo-warnings.ts';
import {
  opfsDisk,
  requestPersist,
  type DiskStorage,
  type RecoveryPreview,
} from '../dataset/disk.ts';
import type { PolicyLinks } from './policy-links.ts';
import {
  defaultUnplugMemory,
  narrowWarning,
  warnedRoles,
  type UnplugMemory,
} from './unplug-memory.ts';
import type { ControlMethods, SessionState } from './session.ts';

/**
 * Gửi file dataset lên Hugging Face (C10 `HubClient.upload` dưới phiên đang đăng nhập), báo tiến độ 0–100. Lỗi
 * ném lỗi có mã `hub.*`.
 */
export type DatasetUploader = (
  repoId: string,
  files: readonly UploadFile[],
  onPct: (pct: number) => void,
) => Promise<UploadOutcome>;

/** Kết quả tải lên: chế độ repo đọc lại từ Hub (`null` khi không đọc được). */
export interface UploadOutcome {
  readonly visibility: RepoVisibility | null;
}

/** Lỗi của bước gửi lên Hub thành lỗi có mã; lỗi không mã thành `hub.network` (không lộ chuỗi gốc). */
function hubError(e: unknown): ContractError {
  const c = e as { code?: unknown; message?: unknown; detail?: unknown } | null;
  if (typeof c?.code === 'string' && c.code.startsWith('hub.')) {
    const detail: Record<string, string | number | boolean> = {};
    for (const [k, v] of Object.entries((c.detail ?? {}) as Record<string, unknown>))
      if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') detail[k] = v;
    return {
      code: c.code as ContractError['code'],
      message: typeof c.message === 'string' ? c.message : '',
      detail,
    };
  }
  return { code: 'hub.network', message: e instanceof Error ? e.name : 'lỗi không rõ' };
}

/** Nguồn của một tay: robot ảo hoặc cổng USB. */
export type ArmSource = 'fake' | 'webserial';

/** Một tay đã kết nối, như UI thấy. */
export interface ArmView extends ArmInfo {
  readonly source: ArmSource;
}

/** Một mẫu đo vòng lặp, kèm thời điểm nhận (ms, đồng hồ chung). */
export interface TickSample extends TickStats {
  readonly t: number;
}

type RangeEvent = RuntimeEvents['runtime.calibration.range'];

/** Câu hỏi calibration đang chờ người dùng trả lời sau khi kết nối một tay (PLAN 3.6, UI mục 5). */
export type CalibrationPrompt = Extract<ConnectCalibration, { kind: 'mismatch' | 'servo_only' }> & {
  /** Lần ghi file xuống servo vừa bị từ chối vì tay đang giữ lực (`hal.torque_on`). */
  readonly torqueOn?: boolean;
};
type JointsEvent = RuntimeEvents['runtime.joints'];

export interface StudioSnapshot {
  readonly worker: 'loading' | 'ready' | 'failed';
  readonly session: SessionState;
  readonly arms: Readonly<Partial<Record<ArmRole, ArmView>>>;
  /**
   * Mô tả tay đang kết nối (C5 `describeArm`): khớp, servo ghép đôi, khớp khoá, servo phụ, định dạng calibration.
   * Runtime chưa có phần thiết bị (trả `null`): không có mục, Platform coi tay là SO-101 như trước.
   */
  readonly devices: Readonly<Partial<Record<ArmRole, ArmDescription>>>;
  readonly joints: Readonly<Partial<Record<ArmRole, JointsEvent>>>;
  /** 120 mẫu gần nhất (2 phút ở 1 mẫu/giây). */
  readonly ticks: readonly TickSample[];
  readonly range: Readonly<Partial<Record<ArmRole, RangeEvent>>>;
  /** Lỗi gần nhất người dùng cần thấy; `null` khi đã đóng. */
  readonly error: ContractError | null;
  /**
   * Dừng khẩn chưa xác nhận (`runtime.estop_incomplete`). Giữ tới khi phiên về `idle` hoặc `estopped` (cảnh báo
   * mang sang từ runtime trước, qua tải lại trang hay Thử lại: chỉ `estopped`; lưu ở sessionStorage):
   * đóng banner hay `reset` thất bại không xoá cảnh báo ngắt nguồn (PLAN 3.6 điểm 5, UI mục 4).
   */
  readonly estopIncomplete: ContractError | null;
  /**
   * Lỗi gần nhất có `detail.action = 'unplug_power'` ở bất kỳ mã nào (`runtime.estop_incomplete`,
   * `runtime.watchdog` khi hết hạn giữ mà torque còn bật, `bus.*` của lệnh tắt): Platform phải hướng dẫn rút
   * nguồn servo. Giữ tới khi phiên về `idle` hoặc `estopped` (mang sang: chỉ `estopped`); đóng banner lỗi không
   * xoá; lưu ở sessionStorage như `estopIncomplete`.
   */
  readonly unplugPower: ContractError | null;
  /**
   * Nhật ký an toàn của phiên (tab): người dùng tự xác nhận đã rút nguồn các tay còn cảnh báo (`confirmUnplugged`).
   * Giữ qua Thử lại sau worker lỗi; mất khi tải lại trang.
   */
  readonly safetyLog: readonly SafetyLogEntry[];
  /**
   * Dừng khẩn giữa lúc calibrate, bản chụp calibration chưa ghi lại được (`detail.restorePending` của
   * `runtime.state`). Theo sự kiện trạng thái gần nhất; tắt khi runtime phát trạng thái không kèm cờ.
   */
  readonly restorePending: boolean;
  /** Hạn giữ vị trí của follower sau fault (`detail.holdUntil`); `null` khi không có. */
  readonly hold: FaultHold | null;
  /**
   * Vào phiên (`startTeleop`/`startRollout`) bị từ chối và runtime đã nhả torque follower (README runtime, "Vào phiên
   * lỗi thì nhả torque", cả SO-101): mã lỗi làm hỏng lượt vào phiên. Giữ tới lần vào phiên sau, dừng khẩn hoặc
   * người dùng đóng; `null` khi không có.
   */
  readonly entryReleased: EntryReleased | null;
  readonly calPrompt: Readonly<Partial<Record<ArmRole, CalibrationPrompt>>>;
  /** Trạng thái ghi gần nhất (`runtime.record`); `null` khi chưa đọc được. */
  readonly record: RecordStatus | null;
  /** Episode trong phiên và dataset trên máy (dựng từ `runtime.record`). */
  readonly recordLog: RecordLog;
  /** Dung lượng kho trình duyệt đọc ở main (`navigator.storage.estimate()`); `null` khi chưa đọc. */
  readonly storage: StorageStatus | null;
  /** Cảnh báo servo (`runtime.servo`): bản chụp lúc vào phiên và theo dõi trong vòng (PLAN 3.9 mục 1c). */
  readonly servo: ServoWarnings;
  /**
   * Mốc (ms, `performance.timeOrigin + performance.now()`) runtime báo giảm nhịp gần nhất (`runtime.throttled`,
   * kể cả khi runtime bỏ episode vì giảm nhịp); `null` khi chưa từng. Màn Ghi dữ liệu khoá nút ghi tới khi ổn định.
   */
  readonly throttledAt: number | null;
  /** Policy trong control.worker (`runtime.policy`, C5 rollout); `null` khi chưa đọc được. */
  readonly policy: PolicyStatus | null;
  /** Lượt rollout đang chạy hoặc gần nhất (`runtime.rollout`); `null` khi chưa rollout lần nào. */
  readonly rollout: RolloutStatus | null;
  /**
   * Dataset trên máy đọc từ OPFS (`DatasetStorage.list`, C9 v0.2), gồm cả dataset của phiên trước; `null` khi chưa
   * đọc hoặc trình duyệt không có OPFS.
   */
  readonly disk: readonly DatasetSummary[] | null;
  /**
   * Xin lưu bền (`navigator.storage.persist()`) sau lần mở dataset đầu: `granted`, `denied` (chỉ cảnh báo, vẫn
   * ghi được), `unsupported`; `null` khi chưa xin.
   */
  readonly persist: 'granted' | 'denied' | 'unsupported' | null;
  /**
   * Nguồn lệnh UI của Faibot M1 bản gọn (`runtime.motion`, C5 `RuntimeMotionApi`): đế khoá và lý do, lift, nguồn đang
   * lái. `null` khi chưa đọc được hoặc follower không phải bản gọn.
   */
  readonly motion: MotionStatus | null;
  /** Leader thứ hai (C5 `RuntimeSecondLeaderApi`, gói hai leader của bản gọn); `null` khi chưa nối. */
  readonly secondLeader: ArmView | null;
  /** Số đọc gần nhất của leader thứ hai (`runtime.second_leader.joints`); `null` khi chưa có. */
  readonly secondJoints: Readonly<Record<string, number>> | null;
  /** Đã có file calibration của leader thứ hai trên máy. */
  readonly secondLeaderFile: boolean;
}

/** Lượt vào phiên hỏng mà follower đã nhả lực. */
export interface EntryReleased {
  readonly method: 'startTeleop' | 'startRollout';
  readonly code: ErrorCode;
}

/** `detail.phase` runtime gắn cho lỗi đọc nhiệt lúc vào phiên, trước `configure` (torque chưa đổi). */
export const ENTRY_CHECK_PHASE = 'entry_check';

/**
 * Lỗi từ chối vào phiên trước khi chạm thiết bị (trạng thái, tham số, calibration, khoá theo loại tay, kiểm nhiệt
 * trước `configure`): torque không đổi, không báo tay đã nhả lực.
 */
export function rejectedBeforeDevice(e: Pick<ContractError, 'code' | 'detail'>): boolean {
  if (e.code === 'bus.overheat' && e.detail !== undefined && 'temperatureC' in e.detail)
    return true;
  // Lỗi đọc nhiệt trước `configure` (runtime gắn `phase: 'entry_check'`; không gắn cho lỗi thiết bị tự chốt).
  if (e.detail?.['phase'] === ENTRY_CHECK_PHASE) return true;
  return (
    e.code.startsWith('policy.') ||
    e.code.startsWith('runtime.estop') ||
    [
      'runtime.invalid_state',
      'runtime.invalid_argument',
      'runtime.invalid_joint_map',
      'runtime.busy',
      'runtime.worker_failed',
      'hal.not_calibrated',
      'hal.calibration_invalid',
    ].includes(e.code)
  );
}

/** Một dòng nhật ký an toàn: thời điểm (ms, đồng hồ tường), việc, các vai, mã cảnh báo đã xoá. */
export interface SafetyLogEntry {
  readonly at: number;
  readonly kind: 'unplug_confirmed';
  readonly roles: readonly ArmRole[];
  readonly codes: readonly ErrorCode[];
}

const INITIAL: StudioSnapshot = {
  worker: 'loading',
  session: 'idle',
  arms: {},
  devices: {},
  joints: {},
  ticks: [],
  range: {},
  error: null,
  estopIncomplete: null,
  unplugPower: null,
  safetyLog: [],
  restorePending: false,
  hold: null,
  entryReleased: null,
  calPrompt: {},
  record: null,
  recordLog: EMPTY_LOG,
  storage: null,
  servo: NO_SERVO_WARNINGS,
  throttledAt: null,
  policy: null,
  rollout: null,
  disk: null,
  persist: null,
  motion: null,
  secondLeader: null,
  secondJoints: null,
  secondLeaderFile: false,
};

const MAX_TICKS = 120;

/** Lỗi đòi rút nguồn servo (`detail.action = 'unplug_power'`), ở mọi mã. */
export function needsUnplug(e: Pick<ContractError, 'detail'>): boolean {
  return e.detail?.['action'] === 'unplug_power';
}

/**
 * Các vai người dùng được tự xác nhận đã rút nguồn (nút "Tôi đã rút nguồn"); `null` khi không được. Chỉ khi cảnh
 * báo ngắt nguồn là cảnh báo mang sang (worker sẵn sàng, phiên `idle` hoặc `estopped`, còn cảnh báo) và không tay
 * nào trong danh sách đang nối: tay đang nối thì phải Dừng khẩn để runtime đọc lại torque.
 */
export function unpluggableRoles(
  s: Pick<StudioSnapshot, 'worker' | 'session' | 'estopIncomplete' | 'unplugPower' | 'arms'>,
): ArmRole[] | null {
  if (s.worker !== 'ready' || (s.session !== 'idle' && s.session !== 'estopped')) return null;
  const warnings = [s.estopIncomplete, s.unplugPower].filter((e) => e !== null);
  if (warnings.length === 0) return null;
  const roles = [...new Set(warnings.flatMap((e) => warnedRoles(e)))];
  if (roles.some((r) => s.arms[r] !== undefined)) return null;
  return roles;
}

/** Lời gọi vào phiên có vòng (`startRollout` khi C5 có): bỏ bản chụp nhiệt của lần trước (PLAN 3.9). */
const STARTS_LOOP: ReadonlySet<string> = new Set(['startTeleop', 'startRollout']);

type Starter = () => {
  client: ControlClient;
  /** Cổng policy do main trao (runtime thật); bản giả và test không có. */
  policy?: PolicyLinks | null;
  dispose(): void;
};

/** Kho trạng thái Platform. Một bản cho cả app; test tạo bản riêng với `starter` riêng. */
export class Studio {
  private snap: StudioSnapshot = INITIAL;
  private readonly listeners = new Set<() => void>();
  private client: ControlClient | null = null;
  private disposeWorker: (() => void) | null = null;
  private policyLinks: PolicyLinks | null = null;

  private readonly calibrations: CalibrationStore;
  /** Kho calibration định dạng riêng (Faibot M1), tách khỏi file LeRobot. */
  private readonly deviceCalibrations: DeviceCalibrationStore;
  private readonly disk: DiskStorage | null;
  /** Lần đầu mở dataset trong phiên thì xin lưu bền (một lần). */
  private persistAsked = false;

  /** Nơi giữ cảnh báo ngắt nguồn qua lần tải lại trang (sessionStorage); `null` khi không có. */
  private readonly unplugMemory: UnplugMemory | null;
  /**
   * Vai còn cảnh báo ngắt nguồn mang sang từ runtime trước (tải lại trang hoặc Thử lại sau worker lỗi). Runtime mới
   * không biết servo cũ còn giữ lực, và nó ở `idle` ngay từ đầu, nên `idle` không chứng minh gì. Mỗi lần runtime
   * mới báo `estopped` (mọi tay đang nối đã xác nhận tắt), vai nào đang nối và đọc lại torque tắt thì bỏ khỏi danh
   * sách; cảnh báo thu hẹp theo vai còn lại, hết vai thì xoá. Không nối tay nào thì không vai nào được bỏ.
   */
  private readonly carriedRoles = new Set<ArmRole>();

  private carry(e: ContractError | null): void {
    if (e) for (const r of warnedRoles(e)) this.carriedRoles.add(r);
  }

  constructor(
    private readonly starter: Starter,
    calibrations?: CalibrationStore,
    disk?: DiskStorage | null,
    unplugMemory?: UnplugMemory | null,
    deviceCalibrations?: DeviceCalibrationStore,
  ) {
    this.calibrations = calibrations ?? new CalibrationStore(MOTORS);
    this.deviceCalibrations = deviceCalibrations ?? new DeviceCalibrationStore();
    this.disk = disk === undefined ? opfsDisk() : disk;
    this.unplugMemory = unplugMemory === undefined ? defaultUnplugMemory() : unplugMemory;
    const kept = this.unplugMemory?.load() ?? null;
    if (kept) {
      this.snap = { ...INITIAL, ...kept };
      this.carry(kept.estopIncomplete);
      this.carry(kept.unplugPower);
    }
  }

  readonly subscribe = (l: () => void): (() => void) => {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  };

  readonly getSnapshot = (): StudioSnapshot => this.snap;

  private set(patch: Partial<StudioSnapshot>): void {
    const prev = this.snap;
    this.snap = { ...prev, ...patch };
    if (
      this.snap.estopIncomplete !== prev.estopIncomplete ||
      this.snap.unplugPower !== prev.unplugPower
    ) {
      this.unplugMemory?.save({
        estopIncomplete: this.snap.estopIncomplete,
        unplugPower: this.snap.unplugPower,
      });
    }
    for (const l of this.listeners) l();
  }

  /**
   * Khởi động worker nếu chưa chạy. Gọi lại sau khi lỗi thì khởi động lại (nút Thử lại). Bản chụp về ban đầu và
   * báo người nghe ngay, trừ cảnh báo ngắt nguồn (`estopIncomplete`, `unplugPower`): worker chết không làm servo
   * tắt, nên cảnh báo giữ (thành cảnh báo mang sang, `carried`) tới khi runtime mới báo `estopped`.
   */
  start(): void {
    if (this.client !== null && this.snap.worker !== 'failed') return;
    this.disposeWorker?.();
    const { estopIncomplete, unplugPower, safetyLog } = this.snap;
    this.carry(estopIncomplete);
    this.carry(unplugPower);
    this.set({
      ...INITIAL,
      estopIncomplete,
      unplugPower,
      safetyLog,
      secondLeaderFile: this.secondLeaderCalibration() !== null,
    });
    let started: ReturnType<Starter>;
    try {
      started = this.starter();
    } catch (e) {
      this.fail(e);
      return;
    }
    const { client } = started;
    this.client = client;
    this.policyLinks = started.policy ?? null;
    this.disposeWorker = () => started.dispose();
    client.on('runtime.state', (p) =>
      this.onState(p.state, p.error, p.detail?.restorePending === true),
    );
    client.on('runtime.error', (e) => this.onError(e));
    client.on('runtime.tick', (s) => {
      const t = performance.timeOrigin + performance.now();
      const ticks = [...this.snap.ticks, { ...s, t }].slice(-MAX_TICKS);
      this.set({ ticks });
    });
    client.on('runtime.joints', (j) => this.set({ joints: { ...this.snap.joints, [j.role]: j } }));
    client.on('runtime.calibration.range', (r) =>
      this.set({ range: { ...this.snap.range, [r.role]: r } }),
    );
    client.on('runtime.record', (r) => this.onRecord(r));
    client.on('runtime.servo', (w) => this.set({ servo: applyServo(this.snap.servo, w) }));
    client.on('runtime.policy', (policy) => this.set({ policy }));
    client.on('runtime.rollout', (rollout) => this.set({ rollout }));
    client.on('runtime.motion', (motion) => this.set({ motion }));
    client.on('runtime.second_leader.joints', (j) => this.set({ secondJoints: j.values }));
    client.ready
      .then(() => client.call('getState', undefined))
      .then(
        (session) => {
          this.set({ worker: 'ready', session });
          void this.quiet('getRecord', undefined).then((r) => {
            if (r.ok && r.value && this.snap.record === null) this.onRecord(r.value);
          });
          void this.quiet('getPolicy', undefined).then((r) => {
            if (r.ok && this.snap.policy === null) this.set({ policy: r.value });
          });
          void this.quiet('getRollout', undefined).then((r) => {
            if (r.ok && this.snap.rollout === null) this.set({ rollout: r.value });
          });
          void this.refreshSecondLeader();
        },
        (e: unknown) => this.fail(e),
      );
  }

  private onState(
    state: SessionState,
    error: ContractError | undefined,
    restorePending = false,
  ): void {
    const patch: { -readonly [K in keyof StudioSnapshot]?: StudioSnapshot[K] } = {
      session: state,
      restorePending,
      servo: applySession(this.snap.servo, this.snap.session, state),
    };
    if (error) Object.assign(patch, this.errorPatch(error));
    const carried = this.carriedRoles.size > 0;
    if ((state === 'estopped' || state === 'idle') && !carried) {
      patch.estopIncomplete = null;
      patch.unplugPower = null;
      patch.hold = null;
    } else if (state === 'estopped' || state === 'idle') {
      patch.hold = null;
    } else if (state === 'estopping') {
      // Dừng khẩn huỷ hạn giữ sau fault (runtime tắt torque ngay).
      patch.hold = null;
    }
    // Dừng khẩn có cảnh báo riêng; vào phiên thành công thì lượt hỏng trước không còn đúng.
    if (state === 'estopping' || state === 'teleop' || state === 'rollout')
      patch.entryReleased = null;
    this.set(patch);
    if (state === 'fault' || state === 'estopped') this.refreshArms();
    // Sau fault: đọc lại torque từng tay từ runtime (ví dụ lệch cặp đã tắt torque follower; fault có hạn giữ thì
    // follower vẫn bật). Không tự đoán, chỉ lấy `ArmInfo` runtime trả.
    if (state === 'fault') void this.refreshAllArms();
    if (state === 'estopped' && carried) void this.confirmCarried();
  }

  /**
   * Sau `estopped`: vai mang sang nào đang nối ở runtime mới và đọc lại torque tắt thì coi là đã xác nhận (runtime chỉ
   * vào `estopped` khi mọi tay đang nối xác nhận tắt). Thu hẹp cảnh báo về các vai còn lại; hết vai thì xoá.
   */
  private async confirmCarried(): Promise<void> {
    const roles = [...this.carriedRoles];
    const read = await Promise.all(roles.map((r) => this.quiet('getArm', r)));
    if (this.snap.session !== 'estopped') return;
    roles.forEach((role, i) => {
      const r = read[i];
      if (r?.ok && r.value?.torque === false) this.carriedRoles.delete(role);
    });
    const keep = [...this.carriedRoles];
    if (keep.length === 0) {
      this.set({ estopIncomplete: null, unplugPower: null });
      return;
    }
    const { estopIncomplete, unplugPower } = this.snap;
    this.set({
      estopIncomplete: estopIncomplete ? narrowWarning(estopIncomplete, keep) : null,
      unplugPower: unplugPower ? narrowWarning(unplugPower, keep) : null,
    });
  }

  /**
   * Người dùng xác nhận đã rút nguồn servo các tay còn cảnh báo (nút "Tôi đã rút nguồn", sau hộp xác nhận). Chỉ làm
   * khi `unpluggableRoles` cho phép (kiểm lại lúc bấm: tay có thể vừa được nối); xoá cảnh báo cho các vai đó, bỏ
   * chúng khỏi danh sách mang sang, ghi một dòng nhật ký an toàn. Trả `false` khi không được xoá.
   */
  confirmUnplugged(): boolean {
    const roles = unpluggableRoles(this.snap);
    if (roles === null) return false;
    const { estopIncomplete, unplugPower } = this.snap;
    // Danh sách mang sang luôn nằm trong các vai cảnh báo nêu; xoá hết cảnh báo thì không còn vai nào chờ.
    this.carriedRoles.clear();
    const codes = [estopIncomplete, unplugPower]
      .filter((e) => e !== null)
      .map((e) => e.code)
      .filter((c, i, all) => all.indexOf(c) === i);
    const entry: SafetyLogEntry = {
      at: performance.timeOrigin + performance.now(),
      kind: 'unplug_confirmed',
      roles,
      codes,
    };
    this.set({
      estopIncomplete: null,
      unplugPower: null,
      safetyLog: [...this.snap.safetyLog, entry],
    });
    return true;
  }

  private onError(e: ContractError): void {
    this.set(this.errorPatch(e));
  }

  /** Phần bản chụp đổi theo một lỗi của runtime. */
  private errorPatch(e: ContractError): Partial<StudioSnapshot> {
    const unplug = needsUnplug(e);
    if (e.detail?.['holdExpired'] === true) {
      // Hết hạn giữ: không thay lỗi gốc của fault, chỉ tắt đếm ngược; torque còn bật thì đòi rút nguồn. Runtime đã
      // tắt torque follower: đọc lại cờ.
      void this.refreshAllArms();
      const h = this.snap.hold;
      return {
        hold: h ? { ...h, expired: true } : { until: 0, holdMs: 0, expired: true },
        ...(unplug ? { unplugPower: e } : {}),
      };
    }
    const patch: { -readonly [K in keyof StudioSnapshot]?: StudioSnapshot[K] } = { error: e };
    if (unplug) patch.unplugPower = e;
    if (e.code === 'runtime.throttled') {
      patch.throttledAt = performance.timeOrigin + performance.now();
      // Báo giảm nhịp lặp mỗi giây khi tab bị ẩn: không đè banner lỗi nghiêm trọng đang hiện (watchdog, dừng khẩn,
      // servo); vẫn ghi mốc để khoá nút ghi.
      const cur = this.snap.error;
      if (cur && cur.code !== e.code && errorText(cur.code).severity === 'error')
        delete patch.error;
    }
    if (e.code === 'runtime.estop_incomplete') {
      patch.estopIncomplete = e;
      patch.hold = null;
    }
    const hold = holdOf(e);
    if (hold) patch.hold = hold;
    return patch;
  }

  private fail(e: unknown): void {
    const error: ContractError =
      e instanceof RpcError
        ? { code: e.code, message: e.message }
        : { code: 'runtime.worker_failed', message: String(e) };
    this.set({ worker: 'failed', error });
  }

  /** Báo lỗi bất ngờ của worker (sự kiện `error` của Worker). */
  /** recorder.worker không chạy được: hiện lỗi riêng, vòng điều khiển vẫn chạy (không ghi được dataset). */
  recorderFailed(reason: string): void {
    this.set({
      error: {
        code: 'runtime.recorder_unavailable',
        message: `recorder.worker không chạy được: ${reason}`,
        detail: { reason },
      },
    });
  }

  workerCrashed(): void {
    this.fail(new RpcError('runtime.worker_failed', 'worker dừng'));
  }

  /**
   * Gọi một phương thức của runtime. Lỗi có mã được ghi vào `error` để banner hiện, rồi ném tiếp
   * cho nơi gọi tự xử lý trạng thái cục bộ.
   */
  async call<K extends keyof ControlMethods>(
    method: K,
    params: ControlMethods[K]['params'],
  ): Promise<ControlMethods[K]['result']> {
    if (this.client === null) throw new RpcError('runtime.worker_failed', 'chưa có worker');
    const starts = STARTS_LOOP.has(method);
    if (starts) {
      this.set({ servo: beforeStart(this.snap.servo), entryReleased: null });
    }
    try {
      return await this.client.call(method, params);
    } catch (e) {
      const err = e instanceof RpcError ? e : new RpcError('runtime.handler_failed', String(e));
      this.set({
        error: {
          code: err.code,
          message: err.message,
          ...(err.detail ? { detail: err.detail } : {}),
        },
      });
      if (starts) await this.checkEntryRelease(method as EntryReleased['method'], err);
      throw err;
    }
  }

  /**
   * Vào phiên hỏng (README runtime, "Vào phiên lỗi thì nhả torque"): đọc lại follower từ runtime; torque đã tắt và
   * lỗi không phải loại từ chối trước khi chạm thiết bị thì báo tay đã nhả lực. Dừng khẩn chen vào có cảnh báo
   * riêng: không báo.
   */
  private async checkEntryRelease(method: EntryReleased['method'], err: RpcError): Promise<void> {
    if (rejectedBeforeDevice(err)) return;
    const r = await this.quiet('getArm', 'follower');
    if (!r.ok || r.value === null) return;
    this.patchArm('follower', { torque: r.value.torque });
    const s = this.snap.session;
    if (r.value.torque || s === 'estopping' || s === 'estopped') return;
    this.set({ entryReleased: { method, code: err.code } });
  }

  /** Đóng cảnh báo tay đã nhả lực khi vào phiên hỏng. */
  dismissEntryReleased(): void {
    this.set({ entryReleased: null });
  }

  /** Như `call` nhưng nuốt lỗi (đã hiện ở banner); trả `undefined` khi lỗi. */
  async tryCall<K extends keyof ControlMethods>(
    method: K,
    params: ControlMethods[K]['params'],
  ): Promise<ControlMethods[K]['result'] | undefined> {
    try {
      return await this.call(method, params);
    } catch {
      return undefined;
    }
  }

  /** Đóng banner lỗi. Cảnh báo dừng khẩn chưa xác nhận không đóng được (chỉ hết khi phiên về idle). */
  dismissError(): void {
    this.set({ error: null });
  }

  /** Đặt lại phiên sau dừng khẩn hoặc lỗi; trả `true` khi runtime đã về `idle`. */
  async reset(): Promise<boolean> {
    if (this.snap.estopIncomplete === null) this.dismissError();
    try {
      await this.call('reset', undefined);
      // Reset có thể ghi lại bản chụp calibrate dở (restorePending): đọc lại cờ của mọi tay.
      await Promise.all(Object.keys(this.snap.arms).map((r) => this.refreshArm(r as ArmRole)));
      return true;
    } catch {
      return false;
    }
  }

  /** Ghi lỗi do chính UI phát hiện (ví dụ file calibration sai dạng). */
  showError(error: ContractError): void {
    this.set({ error });
  }

  /**
   * Kết nối một tay; trả `true` khi thành công. `type`: loại tay (màn Thiết bị chọn cho follower); vắng thì SO-101 theo
   * vai. Kết nối xong đọc mô tả tay (`describeArm`) rồi kiểm calibration theo đúng loại: file LeRobot, hoặc file định
   * dạng riêng ở kho riêng.
   */
  async connect(
    role: ArmRole,
    source: ArmSource,
    portIndex?: number | readonly number[],
    type: string = connectType(role, 'so101_follower'),
  ): Promise<boolean> {
    // Bản gọn có hai bus (hai cổng USB theo thứ tự chọn); tay khác một bus `main`.
    const ports =
      portIndex === undefined ? [] : typeof portIndex === 'number' ? [portIndex] : portIndex;
    const buses = connectBuses(type, source, ports);
    const info = await this.tryCall('connect', { role, type, buses });
    if (info === undefined) return false;
    this.set({ arms: { ...this.snap.arms, [role]: { ...info, source } }, error: null });
    const described = await this.quiet('describeArm', role);
    const desc = described.ok ? described.value : null;
    if (desc !== null) this.set({ devices: { ...this.snap.devices, [role]: desc } });
    if (isM1Lite(desc?.type)) {
      const m = await this.quiet('getMotion', undefined);
      if (m.ok) this.set({ motion: m.value });
    }
    if (isDeviceFormat(desc)) {
      await this.checkDeviceCalibration(role, desc!);
      return true;
    }
    // Luôn so file trên máy với servo, kể cả khi runtime báo đã calibrate: file lệch servo vẫn phải hỏi.
    await this.checkCalibration(role);
    return true;
  }

  /** Điều kiện của file định dạng riêng cho tay này: định dạng, loại, các servo được đo. */
  deviceExpect(desc: ArmDescription): {
    format: string;
    robotType: string;
    servos: string[];
  } {
    return {
      format: desc.capabilities.calibrationFormat ?? '',
      robotType: desc.type,
      servos: servoRows(desc)
        .filter((r) => r.kind !== 'aux')
        .map((r) => r.servo),
    };
  }

  /**
   * Tay có calibration định dạng riêng (không ghi EEPROM, nên servo không mang calibration): có file trên máy thì
   * dùng (`useDeviceCalibration`, runtime đọc lại vị trí để kiểm); lệch robot thì báo lỗi và để tay chưa calibrate,
   * người dùng calibrate lại. Không có file: chưa calibrate.
   */
  private async checkDeviceCalibration(role: ArmRole, desc: ArmDescription): Promise<void> {
    const want = this.deviceExpect(desc);
    const file = this.deviceCalibrations.get(want, role, ROLE_ID[role]);
    if (file === null) {
      // File đã lưu nhưng không còn khớp robot (ví dụ M1 v0.4: servo B, thiếu yaw cổ tay): báo, không im lặng.
      if (this.deviceCalibrations.hasUnreadable(want, role, ROLE_ID[role])) {
        this.set({
          error: {
            code: 'hal.calibration_mismatch',
            message: 'file calibration cũ, calibrate lại',
            detail: { role, reason: 'stale_file' },
          },
        });
      }
      return;
    }
    const used = await this.quiet('useDeviceCalibration', { role, calibration: file });
    if (!used.ok) this.set({ error: toContractError(used.error) });
    await this.refreshArm(role);
  }

  /** File calibration định dạng riêng của tay đang nối (kho trên máy); `null` khi chưa có. */
  deviceCalibrationFile(role: ArmRole): DeviceCalibrationDoc | null {
    const desc = this.snap.devices[role];
    if (!isDeviceFormat(desc)) return null;
    return this.deviceCalibrations.get(this.deviceExpect(desc!), role, ROLE_ID[role]);
  }

  /** Lưu calibration định dạng riêng sau khi calibrate xong, nạp file hay dùng calibration mẫu. */
  saveDeviceCalibration(role: ArmRole, doc: DeviceCalibrationDoc): void {
    this.deviceCalibrations.set(role, ROLE_ID[role], doc);
  }

  /**
   * Loại tay và mục file calibration LeRobot khi tay khác SO-101 (bản gọn: servo theo cấu hình của plugin, kể cả servo
   * B và bánh); SO-101: `undefined` (đường dẫn và 6 motor như trước).
   */
  calibrationSpec(role: ArmRole): CalibrationSpec | undefined {
    const d = this.snap.devices[role];
    if (d === undefined || !isM1Lite(d.type)) return undefined;
    // Trạm bàn và robot di động dùng chung một bộ calibration tay (docs bản gọn mục 1.3 điều 3), chung thư mục với
    // plugin Python (`robots/faibot_m1_lite/`): trạm bàn chỉ đọc/ghi mục tay, giữ mục bánh đã có.
    if (stationOf(d.type) === 'tram_ban') {
      return { type: M1_LITE_TYPE, motors: lerobotServoNames(d), keepOthers: true };
    }
    return { type: d.type, motors: lerobotServoNames(d) };
  }

  /** Gọi runtime mà không hiện banner (lỗi do nơi gọi tự xử lý). */
  private async quiet<K extends keyof ControlMethods>(
    method: K,
    params: ControlMethods[K]['params'],
  ): Promise<{ ok: true; value: ControlMethods[K]['result'] } | { ok: false; error: RpcError }> {
    if (this.client === null)
      return { ok: false, error: new RpcError('runtime.worker_failed', '') };
    try {
      return { ok: true, value: await this.client.call(method, params) };
    } catch (e) {
      return {
        ok: false,
        error: e instanceof RpcError ? e : new RpcError('runtime.handler_failed', String(e)),
      };
    }
  }

  private setPrompt(role: ArmRole, prompt: CalibrationPrompt | null): void {
    const calPrompt = { ...this.snap.calPrompt };
    if (prompt) calPrompt[role] = prompt;
    else delete calPrompt[role];
    this.set({ calPrompt });
  }

  /**
   * Sau khi kết nối (PLAN 3.6 điểm 2): đọc calibration trên servo (chỉ đọc), so với file trên máy. File trùng
   * servo thì dùng luôn; lệch thì hỏi ghi file xuống hay calibrate lại; không có file mà servo đã calibrate
   * thì hỏi có dùng bản trên servo không. Không tự dùng bản đọc từ servo khi người dùng chưa đồng ý.
   */
  async checkCalibration(role: ArmRole): Promise<void> {
    const servo = await this.quiet('readCalibration', role);
    if (!servo.ok) return;
    const d = decideOnConnect(
      this.calibrations.get(role, ROLE_ID[role], this.calibrationSpec(role)),
      servo.value,
    );
    if (d.kind === 'none') return;
    if (d.kind === 'ok') {
      const used = await this.quiet('useCalibration', { role, calibration: d.use });
      // Servo đổi giữa lần đọc và lần dùng (hiếm): runtime giữ calibration cũ, báo lỗi để người dùng thấy.
      if (!used.ok) this.set({ error: toContractError(used.error) });
      await this.refreshArm(role);
      return;
    }
    this.setPrompt(role, d);
  }

  /** Người dùng đồng ý dùng calibration đang có trên servo: dùng nó và lưu thành file trên máy. */
  async acceptServoCalibration(role: ArmRole): Promise<boolean> {
    const p = this.snap.calPrompt[role];
    if (p?.kind !== 'servo_only') return false;
    const r = await this.quiet('useCalibration', { role, calibration: p.servo });
    if (!r.ok) {
      this.set({ error: toContractError(r.error) });
      return false;
    }
    this.calibrations.set(role, ROLE_ID[role], p.servo, this.calibrationSpec(role));
    await this.refreshArm(role);
    this.setPrompt(role, null);
    return true;
  }

  /** Người dùng chọn ghi file trên máy xuống servo. Tay đang giữ lực thì nhắc tắt lực trước. */
  async writeFileCalibration(role: ArmRole): Promise<boolean> {
    const p = this.snap.calPrompt[role];
    if (p?.kind !== 'mismatch') return false;
    const r = await this.quiet('applyCalibration', { role, calibration: p.file });
    if (!r.ok) {
      if (r.error.code === 'hal.torque_on') this.setPrompt(role, { ...p, torqueOn: true });
      else this.set({ error: toContractError(r.error) });
      return false;
    }
    await this.refreshArm(role);
    this.setPrompt(role, null);
    return true;
  }

  /** Tắt torque của tay (người dùng đã đỡ tay), rồi ghi file xuống servo. */
  async releaseAndWriteFile(role: ArmRole): Promise<boolean> {
    const r = await this.quiet('setTorque', { role, on: false });
    if (!r.ok) {
      this.set({ error: toContractError(r.error) });
      return false;
    }
    this.patchArm(role, { torque: false });
    return this.writeFileCalibration(role);
  }

  /** Bỏ câu hỏi calibration (người dùng chọn calibrate lại). */
  dismissCalibrationPrompt(role: ArmRole): void {
    this.setPrompt(role, null);
  }

  // ---------- leader thứ hai (gói hai leader của bản gọn) ----------

  /** File calibration trên máy của leader thứ hai (`teleoperators/so101_leader/leader_b.json`); chưa có: `null`. */
  secondLeaderCalibration(): LeRobotCalibration | null {
    return this.calibrations.get('leader', SECOND_LEADER_ID);
  }

  /**
   * Calibrate leader thứ hai theo đường của vai trò leader (C5): người dùng nối tay đó vào ô Tay leader, calibrate, rồi
   * bấm lưu: Platform chép calibration đang dùng của vai trò leader sang file `leader_b`. Chưa có calibration: `false`.
   */
  async saveLeaderAsSecond(): Promise<boolean> {
    const leader = this.snap.arms.leader;
    if (leader === undefined || !leader.calibrated) return false;
    const r = await this.quiet('readCalibration', 'leader');
    if (!r.ok) {
      this.set({ error: toContractError(r.error) });
      return false;
    }
    this.calibrations.set('leader', SECOND_LEADER_ID, r.value);
    this.set({ secondLeaderFile: true });
    return true;
  }

  /** Nối leader thứ hai kèm file `leader_b` (không ghi gì xuống servo, không bật torque). */
  async connectSecondLeader(source: ArmSource, portIndex?: number): Promise<boolean> {
    const calibration = this.secondLeaderCalibration();
    if (calibration === null) return false;
    const ports = portIndex === undefined ? [] : [portIndex];
    const info = await this.tryCall('connectSecondLeader', {
      type: LEADER_TYPE,
      buses: connectBuses(LEADER_TYPE, source, ports),
      calibration,
    });
    if (info === undefined) return false;
    this.set({ secondLeader: { ...info, source }, error: null });
    return true;
  }

  async disconnectSecondLeader(): Promise<void> {
    try {
      await this.call('disconnectSecondLeader', undefined);
    } catch {
      return;
    }
    this.set({ secondLeader: null, secondJoints: null });
  }

  /** Đọc lại leader thứ hai từ runtime (sau khi worker sẵn sàng, sau dừng khẩn hay đặt lại). */
  async refreshSecondLeader(): Promise<void> {
    const r = await this.quiet('getSecondLeader', undefined);
    if (!r.ok) return;
    if (r.value === null) {
      if (this.snap.secondLeader !== null) this.set({ secondLeader: null, secondJoints: null });
      return;
    }
    const source = this.snap.secondLeader?.source ?? 'fake';
    this.set({ secondLeader: { ...r.value, source } });
  }

  /** Lưu file calibration trên máy sau khi calibrate xong, nạp file hay dùng calibration mẫu. */
  saveCalibration(role: ArmRole, cal: LeRobotCalibration): void {
    this.calibrations.set(role, ROLE_ID[role], cal, this.calibrationSpec(role));
    this.setPrompt(role, null);
  }

  async disconnect(role: ArmRole): Promise<void> {
    await this.tryCall('disconnect', role);
    const arms = { ...this.snap.arms };
    delete arms[role];
    const joints = { ...this.snap.joints };
    delete joints[role];
    const calPrompt = { ...this.snap.calPrompt };
    delete calPrompt[role];
    const devices = { ...this.snap.devices };
    const lite = isM1Lite(devices[role]?.type);
    delete devices[role];
    this.set({ arms, joints, calPrompt, devices, ...(lite ? { motion: null } : {}) });
  }

  /**
   * Đọc lại trạng thái một tay từ runtime (`getArm`): `calibrated` là "đã có calibration đang dùng" theo
   * runtime, UI không tự đặt. Gọi sau mỗi thao tác đổi calibration (dùng, ghi, calibrate xong, huỷ).
   * Tay đã ngắt ở runtime thì bỏ khỏi bản chụp; lỗi RPC thì giữ nguyên.
   */
  async refreshArm(role: ArmRole): Promise<void> {
    const r = await this.quiet('getArm', role);
    if (!r.ok) return;
    const a = this.snap.arms[role];
    if (a === undefined) return;
    const arms = { ...this.snap.arms };
    const devices = { ...this.snap.devices };
    if (r.value === null) {
      delete arms[role];
      delete devices[role];
    } else arms[role] = { ...r.value, source: a.source };
    this.set({ arms, devices });
  }

  /** Đọc lại mọi tay đang nối (`getArm`). */
  private async refreshAllArms(): Promise<void> {
    await Promise.all(Object.keys(this.snap.arms).map((r) => this.refreshArm(r as ArmRole)));
  }

  /** Cập nhật cờ torque của một tay sau thao tác mà runtime không phát sự kiện. */
  patchArm(role: ArmRole, patch: Partial<ArmInfo>): void {
    const a = this.snap.arms[role];
    if (a === undefined) return;
    this.set({ arms: { ...this.snap.arms, [role]: { ...a, ...patch } } });
  }

  /**
   * Sau dừng khẩn đã xác nhận: torque mọi tay tắt. Sau fault: follower còn giữ trong hạn giữ, dừng khẩn
   * chưa xác nhận thì không biết torque; cả hai trường hợp giữ nguyên cờ cũ (không báo tắt khi chưa chắc).
   */
  private refreshArms(): void {
    if (this.snap.session !== 'estopped') return;
    const arms: Partial<Record<ArmRole, ArmView>> = {};
    for (const [role, a] of Object.entries(this.snap.arms) as [ArmRole, ArmView][]) {
      arms[role] = { ...a, torque: false };
    }
    this.set({ arms });
  }

  /** Bỏ số liệu cũ của lượt teleop trước. */
  clearTicks(): void {
    this.set({ ticks: [] });
  }

  clearRange(role: ArmRole): void {
    const range = { ...this.snap.range };
    delete range[role];
    this.set({ range });
  }

  // ---------- Ghi dữ liệu (C5 record) ----------

  /** Việc (task) của episode sắp mở; đặt trước khi gọi `startRecord`. */
  private pendingTask = '';

  private onRecord(next: RecordStatus): void {
    const prev = this.snap.record;
    const recordLog = applyStatus(this.snap.recordLog, prev, next, this.pendingTask);
    // Runtime bỏ episode vì giảm nhịp: tính như một lần báo giảm nhịp (khoá nút ghi tới khi ổn định).
    const throttled =
      prev?.phase === 'recording' &&
      next.phase !== 'recording' &&
      next.error?.code === 'runtime.throttled';
    this.set({
      record: next,
      recordLog,
      ...(next.storage ? { storage: next.storage } : {}),
      ...(throttled ? { throttledAt: performance.timeOrigin + performance.now() } : {}),
    });
  }

  /**
   * Mở dataset để ghi. Tên đã có trên máy thì từ chối (bản D1 chưa ghi tiếp dataset cũ). Trả `true` khi
   * mở được.
   */
  async openDataset(
    repoId: string,
    fps: number,
    cameras: readonly CameraConfig[],
    resume = false,
  ): Promise<boolean> {
    const open = this.snap.record?.phase !== 'closed' && this.snap.record?.repoId === repoId;
    // Xin lưu bền ngay sau thao tác của người dùng (bấm Mở dataset), không chờ kết quả mới ghi.
    this.askPersist();
    const onDisk = this.snap.disk?.some((d) => d.repoId === repoId) ?? false;
    if (
      !resume &&
      !open &&
      (onDisk || this.snap.recordLog.datasets.some((d) => d.repoId === repoId))
    ) {
      this.set({
        error: {
          code: 'dataset.meta_invalid',
          message: 'dataset đã có trên máy',
          detail: { field: 'repoId', exists: true },
        },
      });
      return false;
    }
    const st = await this.tryCall('openDataset', {
      repoId,
      fps,
      cameras,
      ...(resume ? { resume: true } : {}),
    });
    if (st === undefined) return false;
    this.set({
      recordLog: (resume ? resumedDataset : openedDataset)(
        this.snap.recordLog,
        repoId,
        fps,
        cameras,
      ),
    });
    this.onRecord(st);
    return true;
  }

  /** Bắt đầu một episode với việc `task`; trả `true` khi đã vào `record`. */
  async startRecord(task: string): Promise<boolean> {
    this.pendingTask = task;
    return (await this.tryCall('startRecord', { task })) !== undefined;
  }

  async stopRecord(): Promise<boolean> {
    return (await this.tryCall('stopRecord', undefined)) !== undefined;
  }

  async discardEpisode(): Promise<void> {
    await this.tryCall('discardEpisode', undefined);
  }

  async finalizeDataset(): Promise<DatasetHandle | undefined> {
    const h = await this.tryCall('finalizeDataset', undefined);
    if (h !== undefined) {
      this.set({ recordLog: finalizedDataset(this.snap.recordLog, h) });
      void this.refreshDisk();
    }
    return h;
  }

  /** Xin trình duyệt giữ dữ liệu (một lần mỗi phiên); bị từ chối thì chỉ cảnh báo. */
  private askPersist(): void {
    if (this.persistAsked) return;
    this.persistAsked = true;
    void requestPersist().then((r) => {
      this.set({ persist: r === null ? 'unsupported' : r ? 'granted' : 'denied' });
      void this.refreshStorage();
    });
  }

  /** Lỗi của một thao tác trên kho dataset thành lỗi có mã (banner). */
  private diskError(e: unknown, repoId: string, action: string): void {
    const c = e as { code?: unknown; message?: unknown; detail?: Record<string, unknown> } | null;
    const code =
      typeof c?.code === 'string' && c.code.startsWith('dataset.')
        ? (c.code as ContractError['code'])
        : 'dataset.io';
    const message =
      typeof c?.message === 'string'
        ? c.message
        : e instanceof Error
          ? `${e.name}: ${e.message}`
          : String(e);
    const detail: Record<string, string | number | boolean> = { repoId, action };
    for (const [k, v] of Object.entries(c?.detail ?? {}))
      if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') detail[k] = v;
    this.set({ error: { code, message, detail } });
  }

  /** Đọc lại danh sách dataset trên máy (OPFS). */
  async refreshDisk(): Promise<void> {
    if (this.disk === null) return;
    try {
      this.set({ disk: await this.disk.list() });
    } catch (e) {
      this.diskError(e, '', 'list');
    }
  }

  /** Xem trước khôi phục (không xoá gì): episode còn giữ, episode sẽ bị loại. Lỗi thì `null` (banner). */
  async previewRecovery(repoId: string): Promise<RecoveryPreview | null> {
    if (this.disk === null) return null;
    try {
      return await this.disk.preview(repoId);
    } catch (e) {
      this.diskError(e, repoId, 'recover');
      return null;
    }
  }

  /**
   * Khôi phục dataset chết giữa chừng: xoá episode dở và file tạm, giữ episode đã chốt. Đang có writer giữ khoá
   * (tab khác đang ghi) hoặc kho không đủ thông tin thì báo lỗi, không xoá gì. Trả kết quả hoặc `null` khi lỗi.
   */
  async recoverDataset(repoId: string): Promise<DatasetRecovery | null> {
    if (this.disk === null) return null;
    const r = this.snap.record;
    if (r !== null && r.phase !== 'closed' && r.repoId === repoId) {
      this.set({
        error: {
          code: 'runtime.invalid_state',
          message: 'dataset đang mở để ghi',
          detail: { action: 'recover_open_dataset' },
        },
      });
      return null;
    }
    try {
      const out = await this.disk.recover(repoId);
      await this.refreshDisk();
      void this.refreshStorage();
      return out;
    } catch (e) {
      this.diskError(e, repoId, 'recover');
      return null;
    }
  }

  /**
   * Dọn một dataset khỏi máy (`DatasetStorage.clear`), rồi xoá dòng khỏi danh sách. Dataset đang mở để ghi ở tab
   * này thì không dọn; tab khác đang giữ khoá thì kho báo `dataset.state` (`locked`) và giữ nguyên dữ liệu.
   */
  async clearDataset(repoId: string): Promise<boolean> {
    const r = this.snap.record;
    if (r !== null && r.phase !== 'closed' && r.repoId === repoId) {
      this.set({
        error: {
          code: 'runtime.invalid_state',
          message: 'dataset đang mở để ghi',
          detail: { action: 'clear_open_dataset' },
        },
      });
      return false;
    }
    if (this.disk !== null) {
      try {
        await this.disk.clear(repoId);
      } catch (e) {
        this.diskError(e, repoId, 'clear');
        void this.refreshStorage();
        return false;
      }
    }
    this.set({
      recordLog: removedDataset(this.snap.recordLog, repoId),
      disk: this.snap.disk?.filter((d) => d.repoId !== repoId) ?? null,
    });
    void this.refreshStorage();
    return true;
  }

  /** Đọc lại dung lượng kho của trình duyệt. */
  async refreshStorage(): Promise<void> {
    const s = (globalThis as { navigator?: { storage?: StorageManager } }).navigator?.storage;
    if (!s?.estimate) return;
    const e = await s.estimate();
    const persisted = s.persisted ? await s.persisted() : false;
    this.set({
      storage: { usageBytes: e.usage ?? 0, quotaBytes: e.quota ?? 0, persisted },
    });
  }

  /**
   * Tải dataset lên Hugging Face (WP-U02, C10): kiểm toàn vẹn cả dataset (`verify`, hỏng thì dừng, không gửi gì), đọc
   * danh sách file từ kho (chỉ file dataset v3, không có `.faibotic/` và file tạm, PLAN 3.13), rồi gửi qua `uploader`
   * (Platform truyền `HubClient.upload` của phiên đang đăng nhập). Upload làm lại được: lỗi thì trạng thái `error` kèm
   * mã, bấm lại chỉ gửi phần Hub chưa có.
   */
  async uploadDataset(repoId: string, uploader: DatasetUploader): Promise<void> {
    const d = this.snap.recordLog.datasets.find((x) => x.repoId === repoId);
    if (d === undefined || !d.finalized || d.upload.state === 'uploading') return;
    const fail = (error: ContractError): void => {
      this.set({
        error,
        recordLog: uploadChanged(this.snap.recordLog, repoId, { state: 'error', error }),
      });
    };
    this.set({
      recordLog: uploadChanged(this.snap.recordLog, repoId, { state: 'uploading', pct: 0 }),
    });
    if (this.disk === null) {
      fail({
        code: 'dataset.io',
        message: 'trình duyệt không có OPFS',
        detail: { repoId, action: 'upload' },
      });
      return;
    }
    let contents: UploadFile[];
    try {
      // Kiểm toàn kho trước khi đọc hay gửi file nào: dataset hỏng thì không có request nào tới Hub (EC.D).
      await this.disk.verify(repoId);
      const files = await this.disk.files(repoId);
      this.set({
        recordLog: {
          ...this.snap.recordLog,
          datasets: this.snap.recordLog.datasets.map((x) =>
            x.repoId === repoId ? { ...x, files } : x,
          ),
        },
      });
      contents = await this.disk.contents(repoId, files);
    } catch (e) {
      this.diskError(e, repoId, 'upload');
      fail(this.snap.error as ContractError);
      return;
    }
    const still = (): boolean => this.snap.recordLog.datasets.some((x) => x.repoId === repoId);
    let outcome: UploadOutcome;
    try {
      outcome = await uploader(repoId, contents, (pct) => {
        if (still())
          this.set({
            recordLog: uploadChanged(this.snap.recordLog, repoId, { state: 'uploading', pct }),
          });
      });
    } catch (e) {
      if (still()) fail(hubError(e));
      return;
    }
    if (still())
      this.set({
        recordLog: uploadChanged(this.snap.recordLog, repoId, {
          state: 'done',
          visibility: outcome.visibility,
        }),
      });
  }

  /**
   * Nạp policy vào control.worker (C5 `loadPolicy`). `replace`: đang có model khác thì gỡ trước; một cổng policy
   * chỉ nạp một model (cổng chết theo `unloadPolicy`), nên main trao policy.worker và cổng mới rồi mới nạp. Gỡ
   * lỗi (ví dụ đang chạy) thì dừng ở đó, lỗi đã hiện ở banner. Nạp lỗi thì kết thúc policy.worker vừa tạo (không
   * giữ ORT và bộ nhớ GPU của lần nạp hỏng); lần nạp sau tạo worker mới. Trả `true` khi nạp xong.
   */
  async loadPolicy(req: PolicyLoadRequest, replace: boolean): Promise<boolean> {
    let fresh: boolean;
    if (replace) {
      try {
        await this.call('unloadPolicy', undefined);
      } catch {
        return false;
      }
      this.policyLinks?.renew();
      fresh = true;
    } else {
      fresh = this.policyLinks?.ensure() ?? false;
    }
    try {
      await this.call('loadPolicy', req);
      return true;
    } catch (e) {
      // `policy.busy`: một lần nạp khác đang dùng worker này, không được kết thúc nó.
      if (fresh && !(e instanceof RpcError && e.code === 'policy.busy'))
        this.policyLinks?.dispose();
      return false;
    }
  }

  dispose(): void {
    this.disposeWorker?.();
    this.client = null;
    this.policyLinks = null;
  }
}
