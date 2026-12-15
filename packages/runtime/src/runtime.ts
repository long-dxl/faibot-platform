// SPDX-License-Identifier: Apache-2.0
// Runtime của control.worker: cài `RuntimeApi` (C5 v0.1). Giữ các tay đã kết nối (mỗi tay một mutex),
// máy trạng thái phiên, vòng 30 Hz, lớp an toàn và luồng calibrate có bản chụp để khôi phục.
import type {
  ArmConnectRequest,
  ArmDescription,
  ArmDevice,
  ArmPlugin,
  ArmInfo,
  ArmRole,
  CalibrationStep,
  CalibrationStepHooks,
  ContractError,
  DatasetHandle,
  DeviceCalibrationDoc,
  Diagnostic,
  EpisodeResult,
  JointMap,
  JointSpec,
  LeRobotCalibration,
  MotionAck,
  MotionCommand,
  MotionConfig,
  MotionStatus,
  RuntimeMotionApi,
  RuntimeSecondLeaderApi,
  SecondLeaderConnectRequest,
  PolicyLoadRequest,
  PolicySpec,
  PolicyStatus,
  RecordDatasetRequest,
  RecordStatus,
  RolloutStatus,
  RuntimeApi,
  RuntimeDeviceApi,
  RuntimeRolloutApi,
  SafetyConfig,
  RuntimeEvents,
  SessionState,
} from '@faibotic/contracts';
import { BASE_WATCHDOG_DEFAULT_MS, PLUGIN_API_VERSION } from '@faibotic/contracts';
import { wallTime } from './clock.ts';
import { ControlLoop, type CommandSource, type LoopArm, type LoopMotion } from './control.ts';
import {
  checkPluginSupport,
  constrainBounds,
  deviceCommandBounds,
  hasExtraServos,
  isDeviceFault,
  isJointLocked,
  isLiftJoint,
  isVelocityJoint,
  jointKeyOf,
  servoNamesOf,
  type CommandBounds,
} from './device.ts';
import { MotionDriver, type MotionPlan } from './motion/driver.ts';
import { MotionSources } from './motion/sources.ts';
import { RuntimeFailure, failure, toContractError } from './errors.ts';
import { compileJointMap, type CompiledJointMap } from './jointmap.ts';
import { recordAction, recordActionFill, type RecordActionFill } from './record/action.ts';
import { RecordController } from './record/controller.ts';
import {
  PolicyHost,
  PolicyRollout,
  checkPolicyLoadRequest,
  checkRolloutSpec,
  MAX_IMAGE_BYTES,
  type PolicyOpener,
  type PolicyRolloutRequest,
  type RolloutHostApi,
  type RolloutImageSource,
  type RolloutStats,
} from './rollout/index.ts';
import { Mutex } from './mutex.ts';
import { boundsFromCalibration, type BoundsMap, type JointBounds } from './safety/bounds.ts';
import { emergencyStop, type EstopArmReport, type EstopResult } from './safety/estop.ts';
import { DEFAULT_SAFETY, SafetyFilter, validateSafetyConfig } from './safety/filter.ts';
import { checkEntryTemperatures } from './safety/servo.ts';
import type { ThrottleSignal } from './scheduler.ts';
import { SessionMachine, isLoopState } from './session.ts';
import type { ActionSource, RangeMotors, RecordTap, RuntimeDeps } from './types.ts';

interface ArmSlot {
  readonly role: ArmRole;
  readonly plugin: ArmPlugin;
  readonly device: ArmDevice;
  readonly mutex: Mutex;
  torque: boolean;
  /**
   * Calibration đang dùng để quy đổi (C4 `useCalibration`, `applyCalibration`, hoặc kết quả calibrate);
   * `null` là chưa có. Biên kẹp của lớp an toàn suy từ bản này, không đọc lại servo.
   */
  calibration: LeRobotCalibration | null;
  /**
   * Calibration định dạng riêng đang dùng (C5 `RuntimeDeviceApi`; tay có `capabilities.calibrationFormat`). Hai
   * trường loại trừ nhau theo loại tay: tay kiểu LeRobot chỉ có `calibration`, tay định dạng riêng chỉ có trường này.
   */
  deviceCalibration: DeviceCalibrationDoc | null;
  /** Cổng thật (`webserial:<chỉ số>`) tay đang dùng; hai tay không được dùng chung một cổng. */
  readonly ports?: readonly string[];
}

/** Cổng thật của một yêu cầu kết nối (bus ảo không tính). */
function portsOf(buses: ArmConnectRequest['buses']): string[] {
  return Object.values(buses)
    .filter((b) => b.kind !== 'fake' && b.portIndex !== undefined)
    .map((b) => `${b.kind}:${String(b.portIndex)}`);
}

/** Tay dùng calibration định dạng riêng (C4 `ArmCapabilities.calibrationFormat`). */
function isDeviceFormat(slot: ArmSlot): boolean {
  return slot.plugin.capabilities.calibrationFormat !== undefined;
}

/** Gọi nhầm loại calibration (C5): `runtime.invalid_argument`, `detail.field = 'calibration'`. */
function wrongCalibrationKind(slot: ArmSlot, what: string): RuntimeFailure {
  const fmt = slot.plugin.capabilities.calibrationFormat;
  return failure(
    'runtime.invalid_argument',
    fmt === undefined
      ? `${what}: tay ${slot.role} (${slot.plugin.type}) dùng calibration LeRobot`
      : `${what}: tay ${slot.role} (${slot.plugin.type}) dùng calibration ${fmt}`,
    { field: 'calibration', role: slot.role, type: slot.plugin.type },
  );
}

interface RangeRecording {
  readonly promise: Promise<void>;
  latest: RangeMotors | null;
  lastEmit: number;
  stopping: boolean;
  settled: boolean;
}

/** Kết quả nhả torque một tay sau `configure` lỗi. */
interface ReleaseResult {
  readonly slot: ArmSlot;
  /** Lệnh tắt torque đã chạy không lỗi. */
  readonly sent: boolean;
  /** Torque đọc lại; `null` là không đọc được. */
  readonly on: boolean | null;
  /** Dừng khẩn chen vào (`bus.halted`): đường khẩn lo torque. */
  readonly halted: boolean;
}

interface CalibrationRun {
  readonly slot: ArmSlot;
  /** Chỉ số bước kế tiếp được chạy. */
  next: number;
  recording: RangeRecording | null;
  aborting: Promise<ContractError | null> | null;
  /** Calibration đang dùng trước khi calibrate; huỷ xong thì dùng lại (qua `useCalibration`, có so servo). */
  readonly previous: LeRobotCalibration | null;
  /** Như `previous`, với tay định dạng riêng (dùng lại qua `useDeviceCalibration`). */
  readonly previousDevice: DeviceCalibrationDoc | null;
  /** Huỷ lúc bus đang chốt dừng khẩn: chưa ghi lại được bản chụp, ghi ở `reset` sau `resume()`. */
  restorePending: boolean;
}

interface LoopSession {
  readonly control: ControlLoop;
  readonly follower: ArmSlot;
  readonly safety: SafetyFilter;
  readonly fps: number;
  /** Lệnh từ leader (teleop); chỉ phiên này mới ghi được. */
  readonly teleop: boolean;
  /** Hạn nóng của phiên (ms), từ `ArmCapabilities` của các tay. */
  readonly hotIoTimeoutMs: number;
  /** Khoá follower runtime không gửi trong phiên (khớp khoá, thiếu biên, biên sai). */
  readonly rejected: readonly string[];
  /** Action của khớp runtime không ra lệnh khi ghi (`record/action.ts`): goal đang giữ, vị trí đọc của khớp khoá. */
  readonly recordFill: RecordActionFill;
  /** Đế, lift, jog (bản gọn); `null` khi follower không có khớp vận tốc, lift, hay jog. */
  readonly driver: MotionDriver | null;
  /** Phiên dùng leader thứ hai. */
  readonly usesSecond: boolean;
}

/** Tên của leader thứ hai trong báo cáo dừng khẩn (tách khỏi vai trò `leader` của leader thứ nhất). */
export const SECOND_LEADER = 'second_leader';

/** Hạn nóng khai trong plugin; giá trị không hợp lệ thì ném `runtime.invalid_argument`. */
function hotIoTimeoutOf(slot: ArmSlot): number {
  const v = slot.plugin.capabilities.hotIoTimeoutMs;
  if (!(Number.isFinite(v) && v > 0)) {
    throw failure(
      'runtime.invalid_argument',
      `plugin ${slot.plugin.type}: hotIoTimeoutMs không hợp lệ`,
      {
        type: slot.plugin.type,
      },
    );
  }
  return v;
}

/**
 * Lỗi đọc nhiệt lúc vào phiên (trước `configure`, torque chưa đổi): gắn `detail.phase = 'entry_check'` để UI biết chắc
 * runtime chưa chạm torque (không báo tay đã nhả lực). Không gắn cho lỗi thiết bị tự chốt (`isDeviceFault`: thiết bị
 * có thể đã tự tắt torque) và `bus.halted` (dừng khẩn chen vào, đường khẩn lo torque).
 */
export const ENTRY_CHECK_PHASE = 'entry_check';

function entryCheckError(e: unknown): RuntimeFailure {
  const err = toContractError(e);
  if (isDeviceFault(err) || err.code === 'bus.halted') {
    return e instanceof RuntimeFailure ? e : failure(err.code, err.message, err.detail);
  }
  return failure(err.code, err.message, { ...err.detail, phase: ENTRY_CHECK_PHASE });
}

/** Runtime điều khiển; một thể hiện cho mỗi control.worker. */
/** Hạn thử lấy ảnh lúc vào rollout (ms, ngưỡng tạm): camera không trả trong hạn thì `camera.disconnected`. */
export const CAMERA_PROBE_TIMEOUT_MS = 2000;

/** Lệnh chuyển động sai lặp liên tục: báo `runtime.error` tối đa một lần mỗi chừng này ms (theo `action`, trường sai). */
export const MOTION_INVALID_REPORT_MS = 1000;

export class Runtime
  implements
    RuntimeApi,
    RuntimeRolloutApi,
    RuntimeDeviceApi,
    RuntimeMotionApi,
    RuntimeSecondLeaderApi,
    RolloutHostApi
{
  private readonly deps: RuntimeDeps;
  private readonly arms = new Map<ArmRole, ArmSlot>();
  /** Tay đang `connect`, kèm lời hứa xong (thành công hay lỗi) để dừng khẩn chờ đường khẩn của tay vào muộn. */
  private readonly connecting = new Map<ArmRole, Promise<void>>();
  private readonly machine: SessionMachine;
  /** Tuần tự hoá các lệnh đổi phiên; `estop` không đi qua khoá này. */
  private readonly op = new Mutex();
  private safetyConfig: SafetyConfig = DEFAULT_SAFETY;
  private session: LoopSession | null = null;
  private cal: CalibrationRun | null = null;
  private estopping: Promise<void> | null = null;
  private estopActive = false;
  /** Đã gọi đường khẩn, bus của các tay còn chốt (`bus.halted`) tới khi `reset` xác nhận và `resume()`. */
  private latched = false;
  /**
   * Tay chưa xác nhận tắt torque sau dừng khẩn, giữ cả khi tay đã bị ngắt khỏi `arms` (IEC 60204-1 §9.2.5.4):
   * ngắt cổng không làm servo tắt. Chỉ gỡ khi báo cáo dừng khẩn của tay đó xác nhận tắt (kể cả khi kết nối lại
   * lúc phiên còn chốt: `estopLateArm` gọi đường khẩn, đọc lại từng motor). Còn tay ở đây thì `reset` không về
   * `idle`. Theo vai, không theo thiết bị: C4 chưa có định danh thiết bị (README, mục dừng khẩn).
   */
  private readonly unconfirmedOff = new Map<string, EstopArmReport>();
  /** Leader thứ hai (C5 `RuntimeSecondLeaderApi`); không có vai trò riêng, tên `SECOND_LEADER` trong báo cáo khẩn. */
  private second: ArmSlot | null = null;
  private secondConnecting = false;
  /** Nguồn lệnh UI (C5 `RuntimeMotionApi`), sống suốt vòng đời control.worker. */
  private readonly motion: MotionSources;
  /** Đang về gốc lift. */
  private liftHoming = false;
  /** Trạng thái chuyển động đã phát gần nhất (so để chỉ phát khi đổi). */
  private lastMotionKey = '';
  /**
   * Thiết bị đã tự chốt lỗi (`isDeviceFault`: lệch cặp, tự tắt torque); có thể đã tự gọi đường khẩn của bus.
   * `reset` xử lý như sau dừng khẩn: gọi đường khẩn mọi tay, xác nhận tắt, `resume()`, rồi `clearFault()`.
   */
  private deviceFault = false;
  private lastThrottleEmit = -Infinity;
  /** Tăng mỗi lần reset/estop/phiên mới: hạn giữ vị trí của lần fault cũ không còn hiệu lực. */
  private holdEpoch = 0;
  /** Phía runtime của cổng ghi (C5 record). */
  private readonly rec: RecordController;
  /** Lượt rollout bằng policy (WP-504) đang chạy hoặc vừa xong; đóng khi phiên rời `rollout`. */
  private rollout: PolicyRollout | null = null;
  /** Gỡ bộ nghe kết nối của policy khi lượt rollout đóng. */
  private rolloutUnsub: (() => void) | null = null;
  /** Policy nạp qua cổng policy (C5 rollout). */
  private readonly policyHost: PolicyHost;
  private cameraImages: RolloutImageSource | null;

  constructor(deps: RuntimeDeps) {
    this.deps = deps;
    this.machine = new SessionMachine((state, _prev, error) => {
      // Rời `rollout` vì bất kỳ lý do gì (dừng, fault, dừng khẩn): huỷ suy luận đang chạy, bỏ hàng đợi.
      if (state !== 'rollout') {
        this.rollout?.close();
        this.rolloutUnsub?.();
        this.rolloutUnsub = null;
      }
      deps.emit('runtime.state', this.statePayload(state, error));
      this.publishMotion();
    });
    this.motion = new MotionSources(
      () => deps.clock.now(),
      () => wallTime(deps.clock),
      (e) => {
        this.emitError(e);
        this.publishMotion(e);
      },
    );
    this.policyHost = new PolicyHost(deps.clock, deps.emitRollout, (spec) =>
      checkRolloutSpec(spec, null, null),
    );
    if (deps.policyOpener) this.policyHost.attach(deps.policyOpener);
    this.cameraImages = deps.cameraImages ?? null;
    const o = deps.options ?? {};
    this.rec = new RecordController({
      clock: deps.clock,
      port: deps.recordLink,
      emit: deps.emit,
      openTimeoutMs: o.recorderOpenTimeoutMs ?? 5000,
      silenceMs: o.recorderSilenceMs ?? 1000,
      onLost: (e) => this.episodeLost(e),
    });
  }

  // ---------- tiện ích ----------

  /** Sự kiện `runtime.state`, kèm `detail.restorePending` khi calibrate bị dừng khẩn chưa ghi lại bản chụp. */
  private statePayload(state: SessionState, error?: ContractError): RuntimeEvents['runtime.state'] {
    return {
      state,
      ...(error ? { error } : {}),
      ...(this.cal?.restorePending ? { detail: { restorePending: true } } : {}),
    };
  }

  private get periodUi(): number {
    return 1000 / (this.deps.options?.uiHz ?? 30);
  }

  private slot(role: ArmRole): ArmSlot {
    const s = this.arms.get(role);
    if (!s) throw failure('runtime.invalid_state', `chưa kết nối tay ${role}`, { role });
    return s;
  }

  private emitError(e: ContractError): void {
    this.deps.emit('runtime.error', e);
  }

  /**
   * Chạy policy chưa mở cho tay có calibration định dạng riêng (Faibot M1, PLAN 3.15 "Khoá ở đợt 1": chưa có model nào
   * train cho 13 khớp). Ghi dataset đã mở (ADR ghi dataset M1, LOG-GD0 22/11: action đủ 13 chiều theo
   * `record/action.ts`). Từ chối trước khi chạm thiết bị. `startSourceRollout` (nội bộ, không qua RPC) không bị chặn.
   */
  private assertPolicySupported(what: string): void {
    const f = this.arms.get('follower');
    if (f?.plugin.capabilities.calibrationFormat === undefined) return;
    throw failure(
      'runtime.invalid_argument',
      `${what}: chưa chạy policy được với follower ${f.plugin.type} (chưa có model cho các khớp của tay này)`,
      { field: 'followerType', followerType: f.plugin.type },
    );
  }

  /** Vào `fault` kèm lỗi (trừ khi đang `estopped`, trạng thái đó giữ nguyên tới `reset`). */
  private enterFault(e: ContractError): void {
    const st = this.machine.state;
    if (st === 'estopping' || st === 'estopped' || st === 'fault') return;
    this.machine.enter('fault', e);
  }

  /**
   * Thao tác thiết bị ngoài vòng lặp: qua mutex, có hạn (`opTimeoutMs`). Quá hạn thì ném `bus.timeout`;
   * nếu lệnh vẫn đang xếp hàng sau thao tác treo thì bị bỏ, không chạy muộn.
   */
  private async devOp<T>(slot: ArmSlot, what: string, fn: () => Promise<T>): Promise<T> {
    const ms = this.deps.options?.opTimeoutMs ?? 2000;
    const clock = this.deps.clock;
    let cancelled = false;
    const p = slot.mutex.run(() =>
      cancelled ? Promise.reject(failure('bus.timeout', `${what}: đã huỷ`)) : fn(),
    );
    p.catch(() => undefined);
    const TIMEOUT = Symbol('timeout');
    const r = await Promise.race([p, clock.sleepUntil(clock.now() + ms).then(() => TIMEOUT)]);
    if (r === TIMEOUT) {
      cancelled = true;
      throw failure('bus.timeout', `${what} quá ${ms} ms`, { role: slot.role });
    }
    return r as T;
  }

  private async readCalibrationOf(slot: ArmSlot): Promise<LeRobotCalibration> {
    return this.devOp(slot, 'readCalibration', () => slot.device.readCalibration());
  }

  // ---------- kết nối ----------

  connect(req: ArmConnectRequest): Promise<ArmInfo> {
    return this.op.run(async () => {
      this.assertNotEstopping('connect');
      this.machine.require(['idle', 'estopped', 'fault'], 'connect');
      if (this.arms.has(req.role) || this.connecting.has(req.role)) {
        throw failure('runtime.busy', `tay ${req.role} đã kết nối`, { role: req.role });
      }
      const plugin = this.deps.plugins[req.type];
      if (!plugin) {
        throw failure('runtime.invalid_argument', `không có plugin ${req.type}`, {
          type: req.type,
        });
      }
      if (plugin.pluginApiVersion !== PLUGIN_API_VERSION) {
        throw failure(
          'hal.plugin_api_version',
          `plugin ${req.type} dùng API ${String(plugin.pluginApiVersion)}`,
        );
      }
      for (const bus of plugin.capabilities.buses) {
        if (!req.buses[bus]) {
          throw failure('runtime.invalid_argument', `thiếu bus ${bus} cho ${req.type}`, { bus });
        }
      }
      const shared = portsOf(req.buses).filter((p) => this.second?.ports?.includes(p));
      if (shared.length > 0) {
        throw failure(
          'runtime.invalid_argument',
          `tay ${req.role} dùng chung cổng ${shared.join(', ')} với leader thứ hai`,
          { field: 'buses', role: req.role },
        );
      }
      let settled!: () => void;
      this.connecting.set(
        req.role,
        new Promise<void>((r) => {
          settled = r;
        }),
      );
      try {
        const device = await this.openArm(req, plugin);
        const slot: ArmSlot = {
          role: req.role,
          plugin,
          device,
          mutex: new Mutex(),
          torque: false,
          calibration: null,
          deviceCalibration: null,
          ports: portsOf(req.buses),
        };
        try {
          slot.torque = await this.devOp(slot, 'readTorque', () => slot.device.readTorque());
        } catch (e) {
          void device.disconnect().catch(() => undefined);
          throw e;
        }
        this.arms.set(req.role, slot);
        // Phiên còn chốt dừng khẩn, kể cả khi dừng khẩn tới lúc connect đang dở (sau `assertNotEstopping`, lượt
        // đó không gửi gói khẩn tới tay này): gọi đường khẩn ngay để tay vào cùng chốt như các tay khác; `reset`
        // gỡ chốt như thường. Báo cáo của đường khẩn (không phải lần đọc torque ở trên) quyết định tay đã tắt chưa.
        if (this.latched || this.estopActive) await this.estopLateArm(slot);
        return this.info(slot);
      } finally {
        this.connecting.delete(req.role);
        settled();
      }
    });
  }

  /**
   * Mở cổng và kết nối có hạn, để connect treo không giữ khoá lệnh (stop, reset xếp sau nó); kết quả về muộn sau hạn
   * thì đóng/ngắt ngay. Rồi kiểm plugin (trường C4 runtime chưa xử lý, dữ liệu servo sai) trước khi chạm torque.
   */
  private async openArm(req: ArmConnectRequest, plugin: ArmPlugin): Promise<ArmDevice> {
    // Mở cổng và kết nối có hạn, để connect treo không giữ khoá lệnh (stop, reset xếp sau nó).
    // Kết quả về muộn sau hạn thì đóng/ngắt ngay, không giữ lại.
    let timedOut = false;
    const opening = (async () => {
      const ctx = await this.deps.openTransports(req);
      if (timedOut) {
        await Promise.allSettled(Object.values(ctx.transports).map((t) => t.close()));
        throw failure('bus.timeout', 'connect đã hết hạn');
      }
      try {
        const d = await plugin.connect(ctx);
        if (timedOut) {
          await d.disconnect().catch(() => undefined);
          throw failure('bus.timeout', 'connect đã hết hạn');
        }
        return d;
      } catch (e) {
        await Promise.allSettled(Object.values(ctx.transports).map((t) => t.close()));
        throw e;
      }
    })();
    opening.catch(() => undefined);
    const clock = this.deps.clock;
    const ms = this.deps.options?.connectTimeoutMs ?? 5000;
    const TIMEOUT = Symbol('timeout');
    const r = await Promise.race([opening, clock.sleepUntil(clock.now() + ms).then(() => TIMEOUT)]);
    if (r === TIMEOUT) {
      timedOut = true;
      throw failure('bus.timeout', `connect quá ${ms} ms`, { role: req.role });
    }
    const device = r as ArmDevice;
    // Trường C4 runtime chưa xử lý, dữ liệu servo sai: từ chối trước khi chạm torque (LOG-GD0 (b)).
    try {
      checkPluginSupport(plugin, device);
    } catch (e) {
      void device.disconnect().catch(() => undefined);
      throw e;
    }
    return device;
  }

  /** Trạng thái một tay đã kết nối (torque là giá trị đọc lại gần nhất); chưa kết nối thì `null`. */
  armInfo(role: ArmRole): ArmInfo | null {
    const slot = this.arms.get(role);
    return slot ? this.info(slot) : null;
  }

  /** C5 `getArm`: như `armInfo`, qua RPC. Không qua khoá phiên, không chạm bus. */
  getArm(role: ArmRole): Promise<ArmInfo | null> {
    return Promise.resolve(this.armInfo(role));
  }

  private info(slot: ArmSlot): ArmInfo {
    return {
      role: slot.role,
      type: slot.plugin.type,
      torque: slot.torque,
      calibrated: slot.calibration !== null || slot.deviceCalibration !== null,
    };
  }

  disconnect(role: ArmRole): Promise<void> {
    return this.op.run(async () => {
      this.assertNotEstopping('disconnect');
      const slot = this.arms.get(role);
      if (!slot) return;
      const s = this.session;
      if (s && (s.follower === slot || this.usesLeader(slot))) {
        await this.stopLoopSession('idle');
      }
      if (this.cal?.slot === slot) {
        await this.abortCalibration(null, 'idle');
        // Bus còn chốt dừng khẩn: không ghi lại được bản chụp; tay bị ngắt nên bỏ phiên calibrate.
        if (this.cal?.slot === slot) {
          const pending = this.cal.restorePending;
          this.cal = null;
          if (pending) this.deps.emit('runtime.state', this.statePayload(this.machine.state));
        }
      }
      // Ngắt (kể cả khi HAL ném vì không tắt được torque) vẫn bỏ tay khỏi `arms`; tay chưa xác nhận tắt sau dừng
      // khẩn vẫn nằm trong `unconfirmedOff`, phiên giữ `fault` tới khi xác nhận được.
      try {
        await this.devOp(slot, 'disconnect', () => slot.device.disconnect());
      } finally {
        this.arms.delete(role);
      }
    });
  }

  private leaderOfSession: ArmSlot | null = null;

  private usesLeader(slot: ArmSlot): boolean {
    return this.leaderOfSession === slot;
  }

  setTorque(p: { readonly role: ArmRole; readonly on: boolean }): Promise<void> {
    return this.op.run(async () => {
      const slot = this.slot(p.role);
      this.assertNotEstopping('setTorque');
      if (isLoopState(this.machine.state)) {
        throw failure('runtime.busy', 'đang có phiên điều khiển', { state: this.machine.state });
      }
      if (p.on && (this.machine.state === 'estopped' || this.machine.state === 'fault')) {
        this.machine.require(['idle', 'calibrate'], 'bật torque');
      }
      if (this.cal?.slot === slot && this.cal.recording) {
        throw failure('runtime.busy', 'đang ghi biên độ', { role: p.role });
      }
      try {
        await this.devOp(slot, 'setTorque', () => slot.device.setTorque(p.on));
      } catch (e) {
        this.noteDeviceFault(e);
        throw e;
      }
      // Đọc lại trên servo, không tin lệnh vừa gửi.
      slot.torque = await this.devOp(slot, 'readTorque', () => slot.device.readTorque());
    });
  }

  diagnose(role: ArmRole): Promise<readonly Diagnostic[]> {
    return this.op.run(async () => {
      this.assertNotEstopping('diagnose');
      const slot = this.slot(role);
      if (isLoopState(this.machine.state)) {
        throw failure('runtime.busy', 'đang có phiên điều khiển', { state: this.machine.state });
      }
      if (this.cal?.slot === slot && this.cal.recording) {
        throw failure('runtime.busy', 'đang ghi biên độ', { role });
      }
      return this.devOp(slot, 'diagnose', () => slot.device.diagnose());
    });
  }

  // ---------- phiên có vòng lặp ----------

  startTeleop(p: { readonly map: JointMap; readonly fps: number }): Promise<void> {
    return this.op.run(() => this.startLoop('teleop', p.fps, p.map, null));
  }

  /** Phiên `rollout` với một nguồn lệnh bất kỳ (nội bộ và test; không qua RPC): cùng lớp an toàn. */
  startSourceRollout(p: { readonly fps: number; readonly source: ActionSource }): Promise<void> {
    return this.op.run(() => this.startLoop('rollout', p.fps, null, p.source));
  }

  /**
   * Rollout bằng `PolicyRuntime` (WP-504; chưa có trong C5, đề xuất ở README). Nạp policy ngoài khoá phiên
   * (`load` có thể lâu; trả chữ ký cũ nếu đã nạp), kiểm chữ ký với follower trước khi chạm thiết bị, `reset`
   * policy, rồi vào `rollout` qua đúng đường của `startTeleop`: kiểm nhiệt, `configure`, điểm tựa giới hạn bước,
   * và mọi lệnh đi qua lớp an toàn của vòng.
   */
  async startPolicyRollout(req: PolicyRolloutRequest): Promise<PolicySpec> {
    this.assertNotEstopping('rollout');
    this.assertPolicySupported('rollout');
    const spec = await req.policy.load(req.signal);
    return this.op.run(async () => {
      this.assertNotEstopping('rollout');
      this.machine.require(['idle'], 'rollout');
      if (req.fps !== undefined && req.fps !== spec.fps) {
        throw failure(
          'policy.unsupported_model',
          `policy train ở ${spec.fps} fps, vòng điều khiển ${req.fps} fps`,
          { policyFps: spec.fps, fps: req.fps },
        );
      }
      const follower = this.slot('follower');
      checkRolloutSpec(spec, follower.plugin.joints.map(jointKeyOf), req);
      // Lift mở mà chưa về gốc: state lift là NaN, policy không có số để chạy. Báo đúng nguyên nhân trước khi vào phiên.
      const liftWhy = this.liftBlocksRecord(follower, 'không chạy được policy');
      if (liftWhy !== null) throw failure('hal.lift_not_homed', liftWhy, { role: 'follower' });
      const emit = this.deps.emitRollout;
      const r = new PolicyRollout({
        spec,
        clock: this.deps.clock,
        options: {
          ...req,
          onStatus: (st) => {
            req.onStatus?.(st);
            emit?.('runtime.rollout', st);
          },
        },
      });
      await req.policy.reset();
      this.rollout?.close();
      this.rollout = r;
      // Mất kết nối tới policy (bridge): dừng ngay ở tick kế tiếp, không chạy nốt hàng đợi (PLAN 3.12 mục 2).
      const unsub =
        req.policy.onConnectionChange?.((ev) => {
          if (ev.connected) return;
          r.fail(ev.error ?? { code: 'policy.disconnected', message: 'mất kết nối tới policy' });
        }) ?? null;
      try {
        await this.startLoop('rollout', spec.fps, null, r.source);
      } catch (e) {
        unsub?.();
        r.close();
        throw e;
      }
      this.rolloutUnsub = unsub;
      return spec;
    });
  }

  // ---------- C5 rollout (RuntimeRolloutApi, PLAN 3.12 mục 1) ----------

  attachPolicy(opener: PolicyOpener | null): void {
    this.policyHost.attach(opener);
  }

  attachCamera(images: RolloutImageSource | null): void {
    this.cameraImages = images;
  }

  /** Lượt đang chạy, hoặc lượt gần nhất (pha `closed`); kèm số đếm riêng của runtime (`busyAfterCancel`). */
  getRollout(): Promise<RolloutStats | null> {
    return Promise.resolve(this.rollout?.status() ?? null);
  }

  getPolicy(): Promise<PolicyStatus> {
    return Promise.resolve(this.policyHost.status());
  }

  /** Không giữ khoá phiên trong lúc nạp (có thể lâu); `estop()` không chờ việc nạp. Không chạm thiết bị. */
  async loadPolicy(p: PolicyLoadRequest): Promise<PolicyStatus> {
    checkPolicyLoadRequest(p);
    this.machine.require(['idle'], 'loadPolicy');
    return this.policyHost.load({ repo: p.repo, revision: p.revision });
  }

  async unloadPolicy(): Promise<void> {
    if (this.machine.state === 'rollout') {
      throw failure('runtime.busy', 'đang rollout; dừng trước khi gỡ policy');
    }
    await this.policyHost.unload();
  }

  /**
   * `idle` → `rollout` bằng policy đã nạp. Kiểm hết (trạng thái, policy `ready`, `task`, cổng camera và một lần
   * lấy ảnh thử) trước khi chạm thiết bị; rồi đi đúng đường `startPolicyRollout`.
   */
  async startRollout(p: { readonly task?: string }): Promise<RolloutStatus> {
    this.assertNotEstopping('rollout');
    this.machine.require(['idle'], 'startRollout');
    this.assertPolicySupported('startRollout');
    const ready = this.policyHost.ready();
    if (ready === null) throw failure('policy.not_loaded', 'chưa nạp policy');
    const { policy, spec } = ready;
    const task = p?.task;
    if (task !== undefined && typeof task !== 'string') {
      throw failure('runtime.invalid_argument', 'task phải là chuỗi');
    }
    if (spec.needsTask && !(task !== undefined && task.trim() !== '')) {
      throw failure('runtime.invalid_argument', 'policy cần câu lệnh (task)');
    }
    const images = this.cameraImages;
    if (spec.cameras.length > 0) {
      if (images === null) throw failure('camera.disconnected', 'chưa có cổng camera');
      await this.probeCamera(images, spec);
    }
    await this.startPolicyRollout({
      policy,
      ...(images !== null && spec.cameras.length > 0 ? { images } : {}),
      ...(task !== undefined ? { task } : {}),
    });
    const st = this.rollout?.status();
    if (!st) throw failure('runtime.internal', 'không có lượt rollout');
    return st;
  }

  /** Một lần lấy ảnh thử có hạn: camera chưa `streaming` hoặc sai cỡ thì `camera.disconnected`. */
  private async probeCamera(images: RolloutImageSource, spec: PolicySpec): Promise<void> {
    const clock = this.deps.clock;
    const ctrl = new AbortController();
    const timeout = clock
      .sleepUntil(clock.now() + CAMERA_PROBE_TIMEOUT_MS)
      .then(() => 'timeout' as const);
    const got = images({
      tick: 0,
      tMs: wallTime(clock),
      cameras: spec.cameras,
      signal: ctrl.signal,
    });
    got.catch(() => undefined);
    let r: 'timeout' | Readonly<Record<string, unknown>>;
    try {
      r = await Promise.race([got, timeout]);
    } catch (e) {
      const err = toContractError(e);
      throw failure('camera.disconnected', `camera chưa sẵn sàng: ${err.message}`, {
        cause: err.code,
      });
    }
    if (r === 'timeout') {
      ctrl.abort();
      throw failure('camera.disconnected', 'camera không trả ảnh trong hạn', {
        timeoutMs: CAMERA_PROBE_TIMEOUT_MS,
      });
    }
    for (const c of spec.cameras) {
      const img = r[c.name] as { width?: number; height?: number } | undefined;
      if (img?.width !== c.width || img.height !== c.height) {
        throw failure('camera.disconnected', `camera ${c.name} chưa có ảnh đúng cỡ`, {
          camera: c.name,
          maxBytes: MAX_IMAGE_BYTES,
        });
      }
    }
  }

  // ---------- ghi dataset (C5 record, PLAN 3.7 điểm 1) ----------

  openDataset(p: RecordDatasetRequest): Promise<RecordStatus> {
    return this.op.run(async () => {
      this.assertNotEstopping('openDataset');
      this.machine.require(['idle', 'teleop'], 'openDataset');
      if (!(typeof p.repoId === 'string' && /^[\w.-]+\/[\w.-]+$/.test(p.repoId))) {
        throw failure('runtime.invalid_argument', 'repoId phải có dạng <namespace>/<tên>');
      }
      if (!(Number.isFinite(p.fps) && p.fps > 0 && p.fps <= 200)) {
        throw failure('runtime.invalid_argument', `fps không hợp lệ: ${p.fps}`, { fps: p.fps });
      }
      const names = p.cameras.map((c) => c.name);
      if (new Set(names).size !== names.length || !names.every((n) => /^[A-Za-z0-9_-]+$/.test(n))) {
        throw failure('runtime.invalid_argument', 'tên camera trùng hoặc có ký tự lạ');
      }
      const build = this.deps.datasetMeta;
      if (!build || !this.deps.recordLink) {
        throw failure('runtime.recorder_unavailable', 'control.worker chưa nối recorder');
      }
      const follower = this.slot('follower');
      let meta;
      try {
        meta = build({
          repoId: p.repoId,
          fps: p.fps,
          follower: follower.plugin,
          cameras: p.cameras,
        });
      } catch (e) {
        const err = toContractError(e);
        throw failure(
          'runtime.invalid_argument',
          `không dựng được DatasetMeta: ${err.message}`,
          err.code === 'runtime.invalid_argument' ? err.detail : undefined,
        );
      }
      // `resume` chỉ là cờ của kho: recorder khôi phục và nối tiếp (C9 v0.2); runtime không chạm thiết bị ở đây.
      return this.rec.open({
        repoId: p.repoId,
        fps: p.fps,
        meta,
        cameras: names,
        resume: p.resume === true,
      });
    });
  }

  /** Chỉ từ `teleop`: mở episode trên vòng đang chạy (`teleop` → `record`). */
  startRecord(p: { readonly task: string }): Promise<{ readonly episodeIndex: number }> {
    return this.op.run(async () => {
      this.assertNotEstopping('startRecord');
      const s = this.session;
      if (this.machine.state !== 'teleop' || !s?.teleop) {
        throw failure('runtime.invalid_state', `startRecord chỉ chạy khi teleop`, {
          state: this.machine.state,
        });
      }
      if (typeof p.task !== 'string' || p.task.trim() === '') {
        throw failure('runtime.invalid_argument', 'task rỗng');
      }
      if (this.rec.phase === 'closed') throw failure('runtime.invalid_state', 'chưa openDataset');
      // Lift chưa về gốc (hoặc khoá): độ cao không có nghĩa, runtime chặn ghi (không chỉ UI).
      const liftWhy = this.liftBlocksRecord(s.follower);
      if (liftWhy !== null) throw failure('hal.lift_not_homed', liftWhy, { role: 'follower' });
      if (this.rec.phase === 'saving') throw failure('runtime.busy', 'đang lưu episode trước');
      if (this.rec.fps !== s.fps) {
        throw failure(
          'runtime.invalid_argument',
          `fps dataset ${this.rec.fps} khác phiên ${s.fps}`,
          {
            datasetFps: this.rec.fps ?? 0,
            sessionFps: s.fps,
          },
        );
      }
      const index = await this.rec.begin(p.task);
      if (this.session !== s || this.machine.state !== 'teleop') {
        // Phiên đổi trong lúc chờ recorder (fault, dừng khẩn): episode vừa mở bị bỏ.
        this.rec.markRecording(index);
        this.rec.discard({ code: 'runtime.invalid_state', message: 'phiên đổi khi mở episode' });
        throw failure('runtime.invalid_state', 'phiên đổi khi mở episode', {
          state: this.machine.state,
        });
      }
      this.rec.markRecording(index);
      s.control.setRecordTap(this.recordTap(s));
      this.machine.enter('record');
      return { episodeIndex: index };
    });
  }

  /** Nơi nhận của vòng lặp: chuyển mốc và mẫu sang cổng ghi; mất số đọc quá 3 tick liền thì bỏ episode. */
  private recordTap(s: LoopSession): RecordTap {
    return {
      tick: (tick, t) => this.rec.tick(tick, t),
      sample: (x) => {
        const gap = this.rec.sample({ ...x, goal: recordAction(s.recordFill, x.goal, x.present) });
        if (gap && this.session === s) this.dropEpisode(s, gap);
      },
    };
  }

  /** `record` → `teleop` ngay; promise xong khi recorder xác nhận episode đã nằm trong kho. */
  async stopRecord(): Promise<EpisodeResult> {
    const { saving } = await this.op.run(() => {
      const s = this.session;
      if (this.machine.state !== 'record' || !s) {
        throw failure('runtime.invalid_state', 'không có episode đang ghi', {
          state: this.machine.state,
        });
      }
      s.control.setRecordTap(null);
      const saving = this.rec.end();
      saving.catch(() => undefined);
      this.machine.enter('teleop');
      return Promise.resolve({ saving });
    });
    return saving;
  }

  /** `record` → `teleop`, không ghi gì. Gọi thừa không lỗi. */
  discardEpisode(): Promise<void> {
    return this.op.run(() => {
      const s = this.session;
      if (this.machine.state === 'record' && s) {
        s.control.setRecordTap(null);
        this.rec.discard();
        this.machine.enter('teleop');
      }
      return Promise.resolve();
    });
  }

  async finalizeDataset(): Promise<DatasetHandle> {
    const { done } = await this.op.run(() => {
      this.assertNotEstopping('finalizeDataset');
      this.machine.require(['idle', 'teleop'], 'finalizeDataset');
      const done = this.rec.finalize();
      done.catch(() => undefined);
      return Promise.resolve({ done });
    });
    return done;
  }

  getRecord(): Promise<RecordStatus> {
    return Promise.resolve(this.rec.status());
  }

  /** Bỏ episode do runtime phát hiện (bóp nhịp, mất số đọc): gửi `episode.discard`, về `teleop` kèm lỗi. */
  private dropEpisode(s: LoopSession, e: ContractError): void {
    if (this.machine.state !== 'record') return;
    s.control.setRecordTap(null);
    this.rec.discard(e);
    this.machine.enter('teleop', e);
    this.emitError(e);
  }

  /** Recorder tự bỏ episode hoặc im: gỡ nơi nhận, về `teleop` kèm lỗi; teleop chạy tiếp. */
  private episodeLost(e: ContractError): void {
    const s = this.session;
    s?.control.setRecordTap(null);
    if (this.machine.state === 'record') this.machine.enter('teleop', e);
    this.emitError(e);
  }

  /** Phiên có vòng dừng vì lỗi hoặc dừng khẩn lúc `record`: bỏ episode. */
  private discardOnStop(s: LoopSession, e: ContractError): void {
    s.control.setRecordTap(null);
    this.rec.discard(e);
  }

  private async startLoop(
    kind: 'teleop' | 'rollout',
    fps: number,
    map: JointMap | null,
    source: ActionSource | null,
  ): Promise<void> {
    this.assertNotEstopping(kind);
    this.machine.require(['idle'], kind);
    if (!(Number.isFinite(fps) && fps > 0 && fps <= 200)) {
      throw failure('runtime.invalid_argument', `fps không hợp lệ: ${fps}`, { fps });
    }
    const follower = this.slot('follower');
    const fp = follower.plugin;
    let command: CommandSource;
    let leader: ArmSlot | null = null;
    let second: ArmSlot | null = null;
    let compiled: CompiledJointMap | null = null;
    /** Khoá khớp tay (qua `SafetyFilter`) runtime ra lệnh trong phiên. */
    let armKeys: readonly string[];
    if (map) {
      compiled = compileJointMap(
        map,
        this.arms.get('leader')?.plugin ?? null,
        fp,
        this.second?.plugin ?? null,
      );
      leader = compiled.needsPrimary ? this.slot('leader') : null;
      second = compiled.needsSecond ? this.second : null;
      command = {
        kind: 'leader',
        leader: leader ? this.loopArm(leader) : null,
        second: second ? this.loopArm(second) : null,
        map: compiled,
      };
      armKeys = [...compiled.followerKeys, ...compiled.jogKeys];
    } else if (source) {
      command = { kind: 'policy', source };
      armKeys = fp.joints.filter((j) => !isVelocityJoint(j) && !isLiftJoint(j)).map(jointKeyOf);
    } else {
      throw failure('runtime.invalid_argument', 'thiếu nguồn lệnh');
    }
    const leaders = [leader, second].filter((a): a is ArmSlot => a !== null);
    const all = [...leaders, follower];

    // Hạn nóng theo plugin (C4 `ArmCapabilities.hotIoTimeoutMs`); hai tay khác loại thì lấy hạn dài hơn.
    const hot = Math.max(...all.map(hotIoTimeoutOf));
    this.checkTiming(fps, this.safetyConfig.watchdogMs, hot);
    for (const a of all) {
      if (!(isDeviceFormat(a) ? a.deviceCalibration : a.calibration)) {
        throw failure(
          'hal.not_calibrated',
          `tay ${a === this.second ? SECOND_LEADER : a.role} chưa có calibration đang dùng`,
          { role: a.role },
        );
      }
    }
    const cb = this.followerBounds(follower, armKeys);
    const motionKeys = fp.joints
      .filter((j) => isVelocityJoint(j) || isLiftJoint(j))
      .map(jointKeyOf);
    const safety = new SafetyFilter(this.safetyConfig, cb.bounds, {
      enforce: cb.enforce,
      // Trục đế và lift không bao giờ đi qua lọc của khớp tay (bộ lọc riêng ở `motion/driver.ts`).
      blocked: [...cb.rejected, ...motionKeys],
    });
    // Kiểm nhiệt trước `configure` (WP-210, T2.9g): torque chưa bật; quá nhiệt thì từ chối, không bật torque.
    await this.checkTemperatures(all);
    // Cấu hình servo như `configure()` của LeRobot (PLAN 3.6 mục 5.6). Follower bật torque bằng soft start
    // ngay trong `configure` (Goal = Present trước Torque_Enable); runtime không bật thêm.
    await this.configureArms(all);
    // Điểm tựa giới hạn bước: vị trí follower đọc sau khi đã bật torque, nên lệnh đầu tiên của vòng lặp
    // cách vị trí đang giữ không quá một bước.
    let present: Record<string, number>;
    try {
      present = await this.readStateAtEntry(follower);
    } catch (e) {
      await this.abortEntry(all, e);
      throw e;
    }
    const blocked = new Set(cb.rejected);
    safety.reset(
      Object.fromEntries(
        armKeys.filter((k) => k in present && !blocked.has(k)).map((k) => [k, present[k] ?? 0]),
      ),
    );
    // Dừng khẩn xảy ra trong lúc chuẩn bị: không mở phiên.
    this.assertNotEstopping(kind);

    const o = this.deps.options ?? {};
    const periodMs = 1000 / fps;
    const driver = this.motionDriver(follower, compiled, kind === 'rollout', periodMs);
    let session: LoopSession | null = null;
    const loopMotion: LoopMotion | null = driver
      ? {
          driver,
          intent: () => this.motion.intent(),
          afterTick: () => {
            if (session && this.session === session) this.afterMotionTick(session);
          },
        }
      : null;
    const control = new ControlLoop({
      clock: this.deps.clock,
      fps,
      follower: this.loopArm(follower),
      command,
      safety,
      emit: this.deps.emit,
      ioTimeoutMs: o.ioTimeoutMs ?? hot + 3,
      hotIoTimeoutMs: hot,
      sourceTimeoutMs: o.sourceTimeoutMs ?? 0.45 * periodMs,
      uiHz: o.uiHz ?? 30,
      statsWindowMs: o.statsWindowMs ?? 1000,
      jitterLimitMs: o.jitterLimitMs ?? 5,
      jumpLimitMs: o.jumpLimitMs ?? 3 * periodMs,
      onFault: (e) => {
        if (session && this.session === session) this.onLoopFault(session, e);
      },
      onThrottle: (sig) => {
        if (session && this.session === session) this.onThrottle(session, sig);
      },
      initialPresent: present,
      motion: loopMotion,
      ...(follower.plugin.capabilities.stallWarnOnly
        ? { stallWarnOnly: follower.plugin.capabilities.stallWarnOnly }
        : {}),
      ...(this.deps.emitSecondLeader
        ? {
            emitSecond: (values: Readonly<Record<string, number>>, t: number) =>
              this.deps.emitSecondLeader?.('runtime.second_leader.joints', { t, values }),
          }
        : {}),
    });
    // Khoá runtime ra lệnh: tay theo bảng ghép hoặc policy, cộng trục đế và lift do bộ lọc chuyển động gửi.
    const commanded = [...armKeys, ...(driver ? this.motionCommanded(driver) : [])];
    session = {
      control,
      follower,
      safety,
      fps,
      teleop: map !== null,
      hotIoTimeoutMs: hot,
      rejected: cb.rejected,
      recordFill: recordActionFill(fp.joints, commanded, cb.rejected, present),
      driver,
      usesSecond: second !== null,
    };
    this.session = session;
    this.leaderOfSession = leader;
    // Nguồn UI chỉ lái khớp trong `motion` của phiên teleop; phím còn giữ từ trước phải thả rồi bấm lại.
    this.motion.setWatchdogMs(fp.capabilities.base?.watchdogMs);
    this.motion.bind(
      compiled && driver
        ? {
            jog: new Set(compiled.jogKeys),
            base: driver.plan.baseDriven,
            lift: driver.plan.liftDriven,
          }
        : null,
    );
    this.motion.latchHeld();
    this.machine.enter(kind);
    control.start();
    this.publishMotion();
  }

  /**
   * Bộ lọc chuyển động của phiên: có khi follower có trục đế, lift, hoặc bảng có jog. Đế chỉ chạy khi plugin khai
   * `base`; lift chỉ khi khai `lift` (và thiết bị báo đã về gốc). Phiên policy: đế 0, lift giữ (ML.13).
   */
  private motionDriver(
    follower: ArmSlot,
    compiled: CompiledJointMap | null,
    policy: boolean,
    periodMs: number,
  ): MotionDriver | null {
    const fp = follower.plugin;
    const caps = fp.capabilities;
    const velJoints = fp.joints.filter(isVelocityJoint);
    const liftJoint = fp.joints.find(isLiftJoint) ?? null;
    const jogKeys = compiled?.jogKeys ?? [];
    if (velJoints.length === 0 && liftJoint === null && jogKeys.length === 0) return null;
    const byKey = new Map(velJoints.map((j) => [jointKeyOf(j), j]));
    const order = ['x.vel', 'y.vel', 'theta.vel'];
    const baseKeys =
      velJoints.length === 3 && order.every((k) => byKey.has(k))
        ? (order as unknown as readonly [string, string, string])
        : null;
    const liftKey = liftJoint && !isJointLocked(caps, liftJoint) ? jointKeyOf(liftJoint) : null;
    const plan: MotionPlan = {
      baseKeys: caps.base !== undefined ? baseKeys : null,
      baseDriven: !policy && compiled?.baseKeys != null,
      liftKey,
      liftDriven: !policy && compiled?.liftKey != null,
      jogKeys: policy ? [] : jogKeys,
      policy,
    };
    const dev = follower.device;
    return new MotionDriver({
      plan,
      base: caps.base,
      liftBounds: liftKey ? this.liftBounds(follower, liftJoint!) : null,
      liftMaxLeadMm: caps.lift?.maxLeadMm ?? 0,
      liftStepMmPerTick: caps.lift?.stepMmPerTick ?? 0,
      hasLiftJoint: liftJoint !== null,
      liftHomed: typeof dev.liftHomed === 'function' ? () => dev.liftHomed!() === true : null,
      periodMs,
      now: () => this.deps.clock.now(),
      heightStaleMs: caps.base?.watchdogMs ?? BASE_WATCHDOG_DEFAULT_MS,
      onError: (e) => {
        this.emitError(e);
        this.publishMotion(e);
      },
    });
  }

  /** Biên lift (mm): `lift.minMm/maxMm` giao `JointSpec.limits` và `commandBounds()` của thiết bị nếu có. */
  private liftBounds(follower: ArmSlot, joint: JointSpec): JointBounds | null {
    const lift = follower.plugin.capabilities.lift;
    if (!lift) return null;
    let b: JointBounds = { min: lift.minMm, max: lift.maxMm };
    const cut = (x: { min: number; max: number } | undefined): void => {
      if (!x) return;
      b = { min: Math.max(b.min, x.min), max: Math.min(b.max, x.max) };
    };
    cut(joint.limits);
    const dev = follower.device;
    if (typeof dev.commandBounds === 'function') {
      try {
        const t = dev.commandBounds()[jointKeyOf(joint)];
        if (t && Number.isFinite(t.min) && Number.isFinite(t.max)) cut(t);
      } catch {
        return null;
      }
    }
    return b.min <= b.max ? b : null;
  }

  /**
   * Lần đọc follower lúc vào phiên. Lift đã về gốc mà ngoài phiên không ai đọc vị trí lift (runtime không đọc khi rảnh):
   * bộ đếm nhiều vòng không còn biết lift đã quay bao nhiêu vòng nên thiết bị bỏ gốc (tắt torque lift, "chưa về gốc")
   * và ném `hal.lift_not_homed`. Không đoán vòng, cũng không làm hỏng lượt vào phiên: đọc lại một lần (lift giờ không
   * còn được đọc), vào phiên với lift "chưa về gốc" (đế khoá `lift_not_homed`, chặn ghi), báo `hal.lift_not_homed`
   * kèm `detail.action = 'home_again'` để người dùng về gốc lại trong phiên.
   */
  private async readStateAtEntry(follower: ArmSlot): Promise<Record<string, number>> {
    const read = () => this.devOp(follower, 'readState', () => follower.device.readState());
    try {
      return await read();
    } catch (e) {
      const err = toContractError(e);
      const dev = follower.device;
      if (
        err.code !== 'hal.lift_not_homed' ||
        typeof dev.liftHomed !== 'function' ||
        dev.liftHomed()
      ) {
        throw e;
      }
      const present = await read();
      this.emitError({
        ...err,
        retryable: true,
        // Chỉ mất dấu do khoảng trống đọc (`gap`) mới là "về gốc lại"; lý do khác (lift im lặng, mất nguồn) cần kiểm lift.
        detail: {
          ...err.detail,
          role: follower.role,
          action: err.detail?.['reason'] === 'gap' ? 'home_again' : 'check_lift',
        },
      });
      return present;
    }
  }

  /** Khoá trục đế và lift bộ lọc chuyển động gửi trong phiên (cho cách lấy action khi ghi). */
  private motionCommanded(driver: MotionDriver): string[] {
    const p = driver.plan;
    return [...(p.baseKeys ?? []), ...(p.liftKey ? [p.liftKey] : [])];
  }

  /** Sau mỗi tick có bộ lọc chuyển động: ghi đang mở mà lift mất gốc thì bỏ episode; cập nhật trạng thái cho UI. */
  private afterMotionTick(s: LoopSession): void {
    if (this.machine.state === 'record' && this.liftBlocksRecord(s.follower) !== null) {
      this.dropEpisode(s, {
        code: 'hal.lift_not_homed',
        message: 'lift mất gốc giữa episode; độ cao không còn nghĩa, đã bỏ episode',
      });
    }
    this.publishMotion();
  }

  /**
   * Lý do lift chặn ghi dataset hay chạy policy (tài liệu bản gọn mục 5): lift mở (plugin khai `lift`) mà chưa về gốc
   * hay đã mất gốc, nên độ cao không có nghĩa. Lift khoá (plugin không khai `lift`): không chặn, cột lift là hằng 0
   * (thiết bị đọc 0, như plugin Python). Không có khớp lift: `null`.
   */
  private liftBlocksRecord(follower: ArmSlot, what = 'không ghi được dataset'): string | null {
    const j = follower.plugin.joints.find(isLiftJoint);
    if (!j) return null;
    if (isJointLocked(follower.plugin.capabilities, j)) return null;
    const dev = follower.device;
    if (typeof dev.liftHomed !== 'function' || dev.liftHomed() !== true)
      return `lift chưa về gốc, ${what}`;
    return null;
  }

  /**
   * Lúc vào phiên (WP-210, PLAN 3.7 điểm 2): mỗi tay một `readTemperatures` (một `SYNC_READ`) và byte lỗi của
   * chính các gói trả lời đó. Từ `ENTRY_WARN_C` (60 °C): phát `runtime.servo` (`temperatureC`), vẫn vào phiên.
   * Bit OVERHEAT hoặc từ `ENTRY_LIMIT_C` (70 °C) ở bất kỳ tay nào: ném `bus.overheat` (`detail`: role, motor,
   * temperatureC), bên gọi chưa `configure` nên torque không bật. Đọc lỗi thì ném lỗi đó, không vào phiên.
   */
  private async checkTemperatures(arms: readonly ArmSlot[]): Promise<void> {
    // Đọc hết các tay rồi mới ném, để cảnh báo của tay còn lại vẫn tới UI.
    let first: Error | null = null;
    for (const a of arms) {
      try {
        const { temps, status } = await this.devOp(a, 'readTemperatures', async () => {
          const temps = await a.device.readTemperatures();
          return { temps, status: a.device.lastStatus() };
        });
        const r = checkEntryTemperatures(a.role, temps, status, wallTime(this.deps.clock));
        for (const w of r.warnings) this.deps.emit('runtime.servo', w);
        if (r.reject && first === null) {
          const { motor, temperatureC, bit } = r.reject;
          first = failure(
            'bus.overheat',
            `servo ${motor} của ${a.role} ${bit ? 'đang báo quá nhiệt' : `ở ${temperatureC} °C`}, không vào phiên`,
            { role: a.role, motor, temperatureC },
          );
        }
      } catch (e) {
        first ??= entryCheckError(e);
      }
    }
    if (first !== null) throw first;
  }

  /**
   * Gọi `configure()` của từng tay (song song, mỗi tay một bus). Lỗi ở bất kỳ tay nào: không mở phiên và nhả
   * torque mọi tay của lượt này (HAL của follower bật lại torque như `finally` của `torque_disabled`; ở đây
   * nhả như `disconnect` sau lỗi của LeRobot). Tay nào nhả ngay khi tay đó lỗi hoặc khi nó xong mà đã có tay
   * khác lỗi, không chờ cả lượt. Nhả xong đọc lại torque: mọi tay tắt thì ném lỗi của HAL; còn tay bật hoặc
   * không đọc được (bus treo, mất kết nối) thì vào `fault` với `runtime.estop_incomplete` (báo rút nguồn
   * servo, như dừng khẩn không trọn) và ném lỗi đó. Dừng khẩn chen vào (`bus.halted`): đường khẩn lo torque.
   */
  private async configureArms(arms: readonly ArmSlot[]): Promise<void> {
    let first: unknown = null;
    let failed = false;
    const finished: ArmSlot[] = [];
    const releases = new Map<ArmSlot, Promise<ReleaseResult>>();
    const release = (a: ArmSlot): Promise<ReleaseResult> => {
      let r = releases.get(a);
      if (!r) {
        r = this.releaseTorque(a);
        releases.set(a, r);
      }
      return r;
    };
    await Promise.all(
      arms.map(async (a) => {
        try {
          await this.devOp(a, 'configure', () => a.device.configure());
        } catch (e) {
          if (!failed) first = e;
          failed = true;
          await Promise.all([a, ...finished].map(release));
          return;
        }
        finished.push(a);
        if (failed) await release(a);
      }),
    );
    if (!failed) {
      await Promise.all(
        arms.map(async (a) => {
          try {
            const on = await this.devOp(a, 'readTorque', () => a.device.readTorque());
            // Dừng khẩn chen vào: chỉ đường khẩn được báo tắt (theo đọc lại của nó); đọc thấy bật thì luôn ghi.
            if (on || !this.latched) a.torque = on;
          } catch {
            // giữ giá trị cũ; configure đã xong
          }
        }),
      );
      return;
    }
    const cause = toContractError(first);
    // Mọi tay đã qua configure; lượt nhả đã chạy thì dùng lại kết quả.
    const results = await Promise.all(arms.map(release));
    this.noteDeviceFault(cause);
    if (results.some((r) => r.halted)) {
      throw failure(cause.code, `configure lỗi: ${cause.message}`, cause.detail);
    }
    const bad = results.filter((r) => r.on !== false);
    if (bad.length > 0) {
      const e = this.estopIncomplete(
        bad.map((r) => ({
          name: this.estopName(r.slot),
          sent: r.sent,
          confirmed: false,
          // Theo servo (gồm servo B của cặp và servo phụ như bánh xe), không theo khớp.
          unconfirmed: servoNamesOf(r.slot.plugin),
          timedOut: false,
        })),
        { cause: cause.code, phase: 'configure' },
      );
      throw failure(e.code, e.message, e.detail);
    }
    throw failure(cause.code, `configure lỗi: ${cause.message}`, cause.detail);
  }

  /**
   * Vào phiên thất bại sau khi `configure` đã bật torque (lần đọc điểm tựa lỗi): không để tay giữ lực khi phiên
   * không mở. Lỗi thiết bị tự chốt (`isDeviceFault`): vào `fault`, gọi đường khẩn mọi tay của lượt (bus chốt tới
   * `reset`, reset đi đủ chuỗi đường khẩn → `resume` → `clearFault`); chưa xác nhận tắt thì
   * `runtime.estop_incomplete`. Lỗi khác: nhả torque như sau `configure` lỗi, đọc lại; còn bật hoặc không đọc được
   * thì `runtime.estop_incomplete`. Dừng khẩn chen vào (`bus.halted`, đã chốt): đường khẩn lo torque.
   */
  private async abortEntry(arms: readonly ArmSlot[], e: unknown): Promise<void> {
    const err = toContractError(e);
    if (err.code === 'bus.halted' || this.latched || this.estopActive) return;
    const extra = { cause: err.code, phase: 'start' };
    if (isDeviceFault(err)) {
      this.deviceFault = true;
      this.enterFault(err);
      this.latched = true;
      const result = await emergencyStop(this.estopTargets(arms), {
        clock: this.deps.clock,
        timeoutMs: this.deps.options?.estopTimeoutMs ?? 400,
      });
      const bad = this.applyEstopResult(result);
      if (bad.length > 0) this.estopIncomplete(bad, extra);
      return;
    }
    const results = await Promise.all(arms.map((a) => this.releaseTorque(a)));
    if (results.some((r) => r.halted)) return;
    const bad = results.filter((r) => r.on !== false);
    if (bad.length > 0) {
      this.estopIncomplete(
        bad.map((r) => ({
          name: this.estopName(r.slot),
          sent: r.sent,
          confirmed: false,
          unconfirmed: servoNamesOf(r.slot.plugin),
          timedOut: false,
        })),
        extra,
      );
    }
  }

  /** Nhả torque một tay sau `configure` lỗi rồi đọc lại; `on` là `null` khi không đọc được. */
  private async releaseTorque(a: ArmSlot): Promise<ReleaseResult> {
    let sent = true;
    let halted = false;
    try {
      await this.devOp(a, 'nhả torque sau configure lỗi', () => a.device.setTorque(false));
    } catch (e) {
      sent = false;
      if (toContractError(e).code === 'bus.halted') halted = true;
    }
    let on: boolean | null = null;
    try {
      on = await this.devOp(a, 'đọc lại torque sau configure lỗi', () => a.device.readTorque());
    } catch (e) {
      if (toContractError(e).code === 'bus.halted') halted = true;
    }
    // Dừng khẩn chen vào (bus chốt, kể cả khi lần đọc đã xong trước chốt): chỉ báo cáo đọc lại của đường
    // khẩn được đặt tắt (`applyEstopResult`); ở đây chỉ ghi khi đọc thấy bật. Không chốt: ghi theo đọc lại,
    // không đọc được thì coi như còn bật. `ArmInfo.torque` không bao giờ báo tắt khi chưa xác nhận tắt.
    if (this.latched) halted = true;
    if (!halted) a.torque = on ?? true;
    else if (on === true) a.torque = true;
    return { slot: a, sent, on, halted };
  }

  /** Tên của tay trong báo cáo dừng khẩn: vai trò, hoặc `SECOND_LEADER` cho leader thứ hai. */
  private estopName(slot: ArmSlot): string {
    return slot === this.second ? SECOND_LEADER : slot.role;
  }

  /** Tay theo tên báo cáo dừng khẩn. */
  private slotByName(name: string): ArmSlot | undefined {
    if (name === SECOND_LEADER) return this.second ?? undefined;
    return this.arms.get(name as ArmRole);
  }

  /** Mọi tay đang kết nối, gồm leader thứ hai: đích của dừng khẩn, `reset`. */
  private allSlots(): ArmSlot[] {
    return [...this.arms.values(), ...(this.second ? [this.second] : [])];
  }

  private estopTargets(slots: readonly ArmSlot[] = this.allSlots()) {
    return slots.map((a) => ({ name: this.estopName(a), device: a.device }));
  }

  private loopArm(slot: ArmSlot): LoopArm {
    return { role: slot.role, device: slot.device, mutex: slot.mutex };
  }

  /**
   * Biên lệnh của follower, không đọc lại servo. Thiết bị có `commandBounds()` (C4): dùng bảng đó giao với
   * `JointSpec.limits`, luôn kẹp (không có nhánh "không kẹp"). Không có: suy từ calibration LeRobot đang dùng (cùng
   * bản HAL quy đổi) khi `clampToRange`, rồi giao `limits` và bỏ khớp `locked` nếu plugin khai.
   */
  private followerBounds(
    follower: ArmSlot,
    keys: readonly string[],
  ): Omit<CommandBounds, 'bounds'> & {
    readonly bounds: BoundsMap | null;
    readonly enforce: boolean;
  } {
    const dev = follower.device;
    if (typeof dev.commandBounds === 'function') {
      const table = dev.commandBounds.bind(dev);
      return { ...deviceCommandBounds(follower.plugin, table, keys), enforce: true };
    }
    let base: BoundsMap | null = null;
    if (this.safetyConfig.clampToRange) {
      const make = this.deps.createNormalizer;
      const cal = follower.calibration;
      if (!cal) throw failure('hal.not_calibrated', 'follower chưa có calibration đang dùng');
      try {
        const normalizer = make(cal, follower.plugin.joints);
        // `keys` chỉ gồm khớp tay vị trí (trục đế ảo, lift theo mm có bộ lọc riêng, không có biên kiểu này).
        const want = new Set(keys);
        base = boundsFromCalibration(
          cal,
          follower.plugin.joints.filter((j) => want.has(jointKeyOf(j))),
          normalizer,
        );
      } catch (e) {
        throw failure(
          'hal.calibration_invalid',
          `calibration của follower không dùng được: ${toContractError(e).message}`,
        );
      }
    }
    const r = constrainBounds(follower.plugin, base, keys);
    return r.enforce ? r : { bounds: base, rejected: [], enforce: false };
  }

  /** Khoá follower runtime không gửi trong phiên đang chạy (khớp khoá, thiếu biên, biên sai); không có phiên: rỗng. */
  lastRejected(): readonly string[] {
    return this.session?.rejected ?? [];
  }

  /** Lỗi thiết bị tự chốt (`isDeviceFault`) ngoài vòng nóng: vào `fault` để `reset` gỡ chốt. */
  private noteDeviceFault(e: unknown): void {
    const err = toContractError(e);
    if (!isDeviceFault(err)) return;
    this.deviceFault = true;
    this.enterFault(err);
  }

  private onLoopFault(s: LoopSession, e0: ContractError): void {
    this.session = null;
    this.leaderOfSession = null;
    this.motion.bind(null);
    const holdMs = this.deps.options?.faultHoldMs ?? 3000;
    // holdMs và mốc hết hạn (timeOrigin + now, ms) để UI đếm ngược và nhắc đặt tay về vị trí an toàn.
    const holdUntil = wallTime(this.deps.clock) + holdMs;
    const e: ContractError = { ...e0, detail: { ...e0.detail, holdMs, holdUntil } };
    if (isDeviceFault(e0)) this.deviceFault = true;
    this.discardOnStop(s, e);
    this.emitError(e);
    this.enterFault(e);
    void this.holdThenRelease(s.follower, ++this.holdEpoch, holdMs);
  }

  /**
   * Hạn giữ vị trí sau fault: follower giữ goal hiện tại (torque bật) trong `holdMs` để người dùng kịp
   * đỡ tay; hết hạn mà chưa reset thì tắt torque follower, đọc lại `readTorque()`: đã tắt thì báo
   * `runtime.watchdog` (`holdExpired`); còn bật hoặc không đọc được thì báo lỗi của lệnh tắt (hoặc
   * `runtime.watchdog`) kèm `detail.action = 'unplug_power'`, `torqueOn` (`true` | `'unknown'`) và giữ
   * `ArmInfo.torque` theo số đọc lại. Phiên vẫn ở `fault`, người dùng phải `reset`.
   */
  private async holdThenRelease(follower: ArmSlot, epoch: number, holdMs: number): Promise<void> {
    const clock = this.deps.clock;
    await clock.sleepUntil(clock.now() + holdMs);
    if (epoch !== this.holdEpoch || this.machine.state !== 'fault') return;
    if (this.arms.get(follower.role) !== follower) return;
    let offErr: ContractError | null = null;
    try {
      await this.devOp(follower, 'tắt torque khi hết hạn giữ', () =>
        follower.device.setTorque(false),
      );
    } catch (err) {
      offErr = toContractError(err);
      // Dừng khẩn chen vào: bus đã chốt và torque đã tắt qua đường khẩn, không báo gì thêm.
      if (offErr.code === 'bus.halted') return;
    }
    // Đọc lại, không tin lệnh ghi: servo có thể trả gói (kể cả có bit lỗi) mà không chạy lệnh.
    let on: boolean | null = null;
    try {
      on = await this.devOp(follower, 'đọc lại torque sau khi tắt', () =>
        follower.device.readTorque(),
      );
      follower.torque = on;
    } catch (err) {
      if (toContractError(err).code === 'bus.halted') return;
      // không đọc được: giữ `follower.torque` như cũ (coi như còn bật)
    }
    if (on === false) {
      this.emitError({
        code: 'runtime.watchdog',
        message: `hết hạn giữ vị trí ${holdMs} ms, đã tắt torque follower`,
        detail: { holdExpired: true, holdMs },
      });
      return;
    }
    // Còn bật hoặc không xác nhận được: báo rút nguồn servo (như `runtime.estop_incomplete`).
    const base: ContractError = offErr ?? {
      code: 'runtime.watchdog',
      message: 'lệnh tắt torque không có hiệu lực',
    };
    this.emitError({
      ...base,
      message: `hết hạn giữ vị trí ${holdMs} ms nhưng chưa tắt được torque follower (${base.message}); rút nguồn servo`,
      detail: {
        holdExpired: true,
        holdMs,
        role: follower.role,
        torqueOn: on === null ? 'unknown' : true,
        action: 'unplug_power',
      },
    });
  }

  private onThrottle(s: LoopSession, sig: ThrottleSignal): void {
    const e: ContractError = {
      code: 'runtime.throttled',
      message:
        sig.kind === 'jump'
          ? `hai tick cách nhau ${sig.valueMs.toFixed(1)} ms (ngưỡng ${sig.limitMs.toFixed(1)} ms)`
          : `jitter p95 ${sig.valueMs.toFixed(2)} ms vượt ngưỡng ${sig.limitMs} ms`,
      retryable: true,
      detail: { kind: sig.kind, valueMs: sig.valueMs, limitMs: sig.limitMs },
    };
    const recording = this.machine.state === 'record';
    const now = this.deps.clock.now();
    if (recording) {
      // Không ghi dữ liệu lệch: bỏ episode, teleop vẫn chạy.
      this.lastThrottleEmit = now;
      this.dropEpisode(s, e);
      return;
    }
    if (now - this.lastThrottleEmit >= 1000) {
      this.lastThrottleEmit = now;
      this.emitError(e);
    }
  }

  private async stopLoopSession(next: 'idle'): Promise<void> {
    const s = this.session;
    if (!s) return;
    this.session = null;
    this.leaderOfSession = null;
    this.motion.bind(null);
    if (this.machine.state === 'record') {
      // `stop()` lúc ghi: chốt episode như `stopRecord`, lưu nền; lỗi lưu nằm trong `runtime.record`.
      s.control.setRecordTap(null);
      this.rec.end().catch((e: unknown) => this.emitError(toContractError(e)));
    }
    await s.control.stop();
    if (isLoopState(this.machine.state)) this.machine.enter(next);
  }

  stop(): Promise<void> {
    return this.op.run(async () => {
      this.assertNotEstopping('stop');
      const st = this.machine.state;
      if (st === 'idle') return;
      if (isLoopState(st)) {
        await this.stopLoopSession('idle');
        return;
      }
      if (st === 'calibrate') {
        const err = await this.abortCalibration(null, 'idle');
        if (err) throw new RuntimeFailure(err);
        return;
      }
      this.machine.require(['idle', 'teleop', 'record', 'rollout', 'calibrate'], 'stop');
    });
  }

  // ---------- dừng khẩn ----------

  /**
   * Dừng khẩn (PLAN 3.5 mục 3, 3.6 mục 1): gọi đường khẩn `emergencyTorqueOff()` của mọi tay ngay trong lượt
   * gọi (chốt bus bật trước `await` đầu tiên), không chờ mutex, rồi vào `estopping`. Mọi tay xác nhận thì
   * vào `estopped`; còn tay chưa xác nhận (hoặc quá hạn 400 ms) thì vào `fault` với
   * `runtime.estop_incomplete`, không lúc nào qua `estopped`. Gọi lại khi đang dừng: gửi thêm gói khẩn
   * và dùng chung kết quả. Gọi được từ mọi trạng thái, kể cả `estopped` và `fault`.
   */
  estop(): Promise<void> {
    if (this.estopping) {
      for (const a of this.allSlots()) this.fireEmergency(a);
      return this.estopping;
    }
    const run = async (): Promise<void> => {
      this.estopActive = true;
      this.latched = true;
      this.holdEpoch++;
      // Đường khẩn trước mọi việc khác, đồng bộ.
      const stopped = emergencyStop(this.estopTargets(), {
        clock: this.deps.clock,
        timeoutMs: this.deps.options?.estopTimeoutMs ?? 400,
      });
      this.machine.enter('estopping');
      const s = this.session;
      this.session = null;
      this.leaderOfSession = null;
      // Đế, lift, jog không chạy lại khi phím còn giữ: phải thả hết rồi bấm lại.
      this.motion.bind(null);
      this.motion.latchHeld();
      if (s) this.discardOnStop(s, { code: 'runtime.estop', message: 'dừng khẩn' });
      const halting = s ? s.control.halt() : Promise.resolve();
      // Báo vòng ghi biên độ dừng (không chờ: thiết bị có thể treo).
      const cal = this.cal;
      let stopping: Promise<unknown> = Promise.resolve();
      if (cal?.recording && !cal.recording.stopping) {
        cal.recording.stopping = true;
        stopping = Promise.resolve()
          .then(() => cal.slot.plugin.calibration.stopRecording(cal.slot.device))
          .catch(() => undefined);
      }
      const result = await stopped;
      let bad = this.applyEstopResult(result);
      if (bad.length === 0 && this.connecting.size > 0) bad = await this.awaitLateArms();
      if (bad.length === 0) this.machine.enter('estopped');
      else this.estopIncomplete(bad);
      // Dọn dẹp, mọi bước có hạn. Bus còn chốt: huỷ calibrate chỉ ghi lại bản chụp lúc `reset`.
      const clock = this.deps.clock;
      await Promise.race([stopping, clock.sleepUntil(clock.now() + 200)]);
      await halting;
      if (this.cal) await this.abortCalibration(null, 'estopped');
    };
    this.estopping = run().finally(() => {
      this.estopActive = false;
      this.estopping = null;
    });
    return this.estopping;
  }

  /**
   * Tay vào `arms` sau khi dừng khẩn đã gửi (F2): gọi đường khẩn của tay đó, cập nhật torque. Chưa xác nhận
   * thì `fault` với `runtime.estop_incomplete`; đang `estopping` thì lượt dừng khẩn đang chạy tự báo (nó đọc
   * `unconfirmedOff`).
   */
  private async estopLateArm(slot: ArmSlot): Promise<void> {
    const result = await emergencyStop(this.estopTargets([slot]), {
      clock: this.deps.clock,
      timeoutMs: this.deps.options?.estopTimeoutMs ?? 400,
    });
    const bad = this.applyEstopResult(result);
    if (bad.length > 0 && this.machine.state !== 'estopping') this.estopIncomplete(bad);
  }

  /**
   * Dừng khẩn tới lúc có tay đang `connect`: tay đó vào `arms` sau lượt khẩn và nhận đường khẩn riêng
   * (`estopLateArm`). Giữ `estopping` tới khi các connect đó xong, có hạn `estopTimeoutMs`, để không phát
   * `estopped` khi tay vào muộn chưa xác nhận tắt. Trả mọi tay chưa xác nhận; quá hạn thì tay còn đang connect
   * tính là chưa xác nhận (`sent = false`).
   */
  private async awaitLateArms(): Promise<EstopArmReport[]> {
    const clock = this.deps.clock;
    const ms = this.deps.options?.estopTimeoutMs ?? 400;
    const pending = [...this.connecting.values()];
    const done = await Promise.race([
      Promise.all(pending).then(() => true),
      clock.sleepUntil(clock.now() + ms).then(() => false),
    ]);
    const bad = [...this.unconfirmedOff.values()];
    if (done) return bad;
    for (const role of this.connecting.keys()) {
      if (bad.some((r) => r.name === role)) continue;
      bad.push({ name: role, sent: false, confirmed: false, unconfirmed: [], timedOut: true });
    }
    return bad;
  }

  /** Gửi thêm gói khẩn (gọi lại `estop` khi đang dừng); bus dùng chung kết quả đọc lại của lượt đang chạy. */
  private fireEmergency(a: ArmSlot): void {
    try {
      void Promise.resolve(a.device.emergencyTorqueOff()).catch(() => undefined);
    } catch {
      // đường khẩn không được ném; lượt đang chạy vẫn báo cáo
    }
  }

  /**
   * Cập nhật torque theo báo cáo; trả báo cáo của mọi tay chưa xác nhận tắt, gồm cả tay đã ngắt khỏi `arms`
   * mà chưa từng được xác nhận (`unconfirmedOff`).
   */
  private applyEstopResult(result: EstopResult): EstopArmReport[] {
    for (const r of result.arms) {
      const role = r.name;
      const a = this.slotByName(role);
      if (!a) continue;
      if (r.confirmed) {
        a.torque = false;
        this.unconfirmedOff.delete(role);
      } else {
        // Chưa xác nhận tắt: coi như còn bật, không giữ giá trị cũ (có thể là tắt đọc trước khi HAL bật lại).
        a.torque = true;
        this.unconfirmedOff.set(role, r);
      }
    }
    return [...this.unconfirmedOff.values()];
  }

  /**
   * Dừng khẩn không trọn: có tay chưa xác nhận tắt torque. Vào `fault` với `runtime.estop_incomplete`
   * (`detail.roles`, `detail.motors` dạng `vai.motor`, `detail.sent`, `detail.action = 'unplug_power'`), để
   * UI cảnh báo đỏ và hướng dẫn rút nguồn servo.
   */
  private estopIncomplete(
    bad: readonly EstopArmReport[],
    extra: Readonly<Record<string, string>> = {},
  ): ContractError {
    const roles = bad.map((r) => r.name);
    const gone = roles.filter((r) => this.slotByName(r) === undefined);
    const e: ContractError = {
      code: 'runtime.estop_incomplete',
      message: `chưa xác nhận tắt được torque của ${roles.join(', ')}; rút nguồn servo ngay`,
      detail: {
        roles: roles.join(','),
        motors: bad.flatMap((r) => this.unconfirmedOf(r).map((m) => `${r.name}.${m}`)).join(','),
        sent: bad.every((r) => r.sent),
        action: 'unplug_power',
        // Tay đã ngắt cổng mà chưa xác nhận tắt: servo có thể vẫn giữ lực.
        ...(gone.length > 0 ? { disconnected: gone.join(',') } : {}),
        ...extra,
      },
    };
    this.emitError(e);
    if (this.machine.state === 'fault') {
      // Đã ở `fault` (reset chưa xác nhận được): phát lại trạng thái kèm lỗi mới để UI giữ cảnh báo.
      this.deps.emit('runtime.state', this.statePayload('fault', e));
    } else {
      this.machine.enter('fault', e);
    }
    return e;
  }

  /**
   * Servo chưa xác nhận của một báo cáo. Đường khẩn treo, ném, hay quá hạn (`*`, hoặc rỗng khi chưa xác nhận):
   * tay có servo ngoài khớp (cặp ghép đôi, bánh xe) thì liệt kê đủ mọi servo của plugin; tay một-servo-một-khớp
   * giữ nguyên như cũ.
   */
  private unconfirmedOf(r: EstopArmReport): readonly string[] {
    const plugin = this.slotByName(r.name)?.plugin;
    const unknown =
      (r.unconfirmed.length === 1 && r.unconfirmed[0] === '*') ||
      (r.unconfirmed.length === 0 && !r.confirmed);
    if (plugin && unknown && hasExtraServos(plugin)) return servoNamesOf(plugin);
    return r.unconfirmed;
  }

  private assertNotEstopping(what: string): void {
    if (this.estopActive || this.machine.state === 'estopping') {
      throw failure('runtime.invalid_state', `${what}: đang dừng khẩn`);
    }
  }

  /**
   * Phiên calibrate bị dừng khẩn giữa chừng: sau `resume()` mới ghi lại được bản chụp (T1.7). Lỗi thì vào
   * `fault` và ném, phiên không về `idle`.
   */
  private async restoreAfterEstop(): Promise<void> {
    const cal = this.cal;
    if (!cal?.restorePending) return;
    cal.restorePending = false;
    const err = await this.abortCalibration(null, 'estopped');
    if (err) {
      if (this.machine.state !== 'fault') this.machine.enter('fault', err);
      throw new RuntimeFailure(err);
    }
  }

  /**
   * Thoát `estopped` hoặc `fault` về `idle`. Sau dừng khẩn (bus còn chốt): gọi lại đường khẩn của mọi tay;
   * mọi tay xác nhận thì mới `resume()` (gỡ chốt), ghi lại bản chụp calibrate nếu đang dở, rồi về `idle`.
   * Chưa xác nhận: giữ chốt, ở `fault` với `runtime.estop_incomplete` và ném lỗi đó (PLAN 3.6 mục 1).
   * Tay đã ngắt mà chưa xác nhận tắt (`unconfirmedOff`) cũng tính là chưa xác nhận, tới khi kết nối lại và
   * đường khẩn của tay đó xác nhận tắt.
   */
  reset(): Promise<void> {
    return this.op.run(async () => {
      if (this.estopping) await this.estopping;
      const st = this.machine.state;
      if (st === 'idle') return;
      this.machine.require(['estopped', 'fault'], 'reset');
      // Thiết bị tự chốt lỗi (có thể đã tự gọi đường khẩn của bus): gỡ như sau dừng khẩn, xác nhận tắt trước.
      if (this.deviceFault) this.latched = true;
      if (this.latched) {
        const epoch = this.holdEpoch;
        const result = await emergencyStop(this.estopTargets(), {
          clock: this.deps.clock,
          timeoutMs: this.deps.options?.estopTimeoutMs ?? 400,
        });
        if (this.holdEpoch !== epoch) {
          // Dừng khẩn mới xen vào trong lúc kiểm: lượt đó quyết định trạng thái, reset bỏ.
          if (this.estopping) await this.estopping;
          throw failure('runtime.invalid_state', 'reset: có dừng khẩn mới');
        }
        const bad = this.applyEstopResult(result);
        if (bad.length > 0) throw new RuntimeFailure(this.estopIncomplete(bad));
        for (const a of this.allSlots()) a.device.resume();
        this.latched = false;
        this.deviceFault = false;
      }
      // C4 `clearFault`: sau `resume()`, chỉ xoá chốt; bật torque lần sau thiết bị kiểm lại cặp.
      for (const a of this.allSlots()) a.device.clearFault?.();
      this.holdEpoch++;
      await this.restoreAfterEstop();
      this.motion.latchHeld();
      this.machine.enter('idle');
      this.publishMotion();
    });
  }

  private checkTiming(fps: number, watchdogMs: number, hot: number): void {
    const period = 1000 / fps;
    if (period < hot + 4) {
      throw failure(
        'runtime.invalid_argument',
        `chu kỳ ${period.toFixed(1)} ms ngắn hơn hạn bus ${hot} ms + 4 ms`,
        {
          fps,
          hotIoTimeoutMs: hot,
        },
      );
    }
    const minWatchdog = 5 * period + 2 * hot;
    if (watchdogMs < minWatchdog) {
      throw failure(
        'runtime.invalid_argument',
        `watchdog ${watchdogMs} ms nhỏ hơn ${minWatchdog.toFixed(1)} ms ở ${fps} fps`,
        {
          fps,
          watchdogMs,
          minWatchdogMs: minWatchdog,
          hotIoTimeoutMs: hot,
        },
      );
    }
  }

  setSafety(c: SafetyConfig): Promise<void> {
    const why = validateSafetyConfig(c);
    if (why) return Promise.reject(failure('runtime.invalid_argument', `SafetyConfig: ${why}`));
    if (this.session) {
      try {
        this.checkTiming(
          1000 / this.session.control.periodMs,
          c.watchdogMs,
          this.session.hotIoTimeoutMs,
        );
      } catch (e) {
        return Promise.reject(e instanceof Error ? e : new Error(String(e)));
      }
    }
    this.safetyConfig = c;
    const s = this.session;
    if (s) {
      s.safety.setConfig(c);
      s.control.setWatchdogMs(c.watchdogMs);
    }
    return Promise.resolve();
  }

  getState(): Promise<SessionState> {
    return Promise.resolve(this.machine.state);
  }

  // ---------- nguồn lệnh UI: đế, lift, jog (C5 `RuntimeMotionApi`, bản gọn) ----------

  /** Lần cuối báo `runtime.invalid_argument` của lệnh chuyển động, theo `action` và trường sai. */
  private readonly invalidMotionAt = new Map<string, number>();

  /**
   * Nhận một lệnh từ UI. Không qua khoá phiên (lệnh tới 20 lần/giây, không chạm bus): chỉ ghi nhận, vòng lặp đọc ở tick
   * kế tiếp. Lệnh sai (NaN, vô cực, vượt mức) ném `runtime.invalid_argument` và nguồn đó dừng (đế về 0 qua dốc phanh).
   * Đang có phiên chuyển động thì cũng phát `runtime.error` (`detail.action = 'stop'`) và `runtime.motion.lastError`:
   * UI gửi lệnh kiểu bắn rồi quên vẫn thấy vì sao đế dừng.
   */
  setMotionCommand(c: MotionCommand): Promise<MotionAck> {
    try {
      this.motion.setWatchdogMs(this.arms.get('follower')?.plugin.capabilities.base?.watchdogMs);
      const ack = this.motion.receive(c);
      this.publishMotion();
      return Promise.resolve(ack);
    } catch (e) {
      const err = toContractError(e);
      if (this.session?.driver && err.code === 'runtime.invalid_argument') {
        const stopped: ContractError = { ...err, detail: { ...err.detail, action: 'stop' } };
        // Gộp: lệnh sai lặp liên tục (UI bơm 20 lần/giây) chỉ báo một lần mỗi `MOTION_INVALID_REPORT_MS` theo
        // `action` và trường sai; mỗi lệnh vẫn bị từ chối.
        const key = `${String(stopped.detail?.['action'])}\u0000${String(stopped.detail?.['field'])}`;
        const now = this.deps.clock.now();
        const last = this.invalidMotionAt.get(key);
        if (last === undefined || now - last >= MOTION_INVALID_REPORT_MS) {
          this.invalidMotionAt.set(key, now);
          this.emitError(stopped);
          this.publishMotion(stopped);
        } else this.publishMotion();
      } else this.publishMotion();
      return Promise.reject(e instanceof Error ? e : new Error(String(e)));
    }
  }

  setMotionConfig(c: MotionConfig): Promise<void> {
    try {
      const f = this.arms.get('follower');
      this.motion.setWatchdogMs(f?.plugin.capabilities.base?.watchdogMs);
      this.motion.setConfig(c);
      return Promise.resolve();
    } catch (e) {
      return Promise.reject(e instanceof Error ? e : new Error(String(e)));
    }
  }

  getMotionConfig(): Promise<MotionConfig> {
    return Promise.resolve(structuredClone(this.motion.config));
  }

  getMotion(): Promise<MotionStatus> {
    return Promise.resolve(this.motionStatus());
  }

  /** Trạng thái nguồn lệnh hiện tại (C5 `MotionStatus`). */
  private motionStatus(lastError?: ContractError): MotionStatus {
    const f = this.arms.get('follower');
    const s = this.session;
    const driver = s?.driver ?? null;
    const caps = f?.plugin.capabilities;
    const liftJoint = f?.plugin.joints.find(isLiftJoint);
    let lift: MotionStatus['lift'] = 'none';
    if (f && liftJoint) {
      if (isJointLocked(caps!, liftJoint)) lift = 'locked';
      else if (this.liftHoming) lift = 'homing';
      else lift = f.device.liftHomed?.() === true ? 'ready' : 'not_homed';
    }
    const hasBase =
      f !== undefined && caps?.base !== undefined && f.plugin.joints.some(isVelocityJoint);
    let baseLocked: MotionStatus['baseLocked'];
    if (!hasBase) baseLocked = 'no_base';
    else if (this.motion.latched) baseLocked = 'estop_release';
    else if (this.machine.state === 'rollout') baseLocked = 'policy';
    else if (liftJoint && lift !== 'ready') baseLocked = 'lift_not_homed';
    else if (driver) baseLocked = driver.lock;
    else baseLocked = false;
    const intent = this.motion.bound ? this.motion.intent() : null;
    const ceiling = baseLocked === false && driver?.ceiling ? driver.ceiling : null;
    return {
      t: wallTime(this.deps.clock),
      baseLocked,
      lift,
      activeSource: intent?.source ?? null,
      jogging: intent
        ? Object.entries(intent.joints)
            .filter(([, v]) => v !== 0)
            .map(([k]) => k)
        : [],
      ceiling: ceiling ? { linearMps: ceiling.linearMps, angularDps: ceiling.angularDps } : null,
      lastSeq: this.motion.lastSeq(),
      ...(lastError ? { lastError } : {}),
    };
  }

  /** Phát `runtime.motion` khi trường nào (trừ `t`) đổi, hoặc khi có lỗi mới. */
  private publishMotion(lastError?: ContractError): void {
    const emit = this.deps.emitMotion;
    if (!emit) return;
    const st = this.motionStatus(lastError);
    const { t: _t, ...rest } = st;
    const key = JSON.stringify(rest);
    if (key === this.lastMotionKey && !lastError) return;
    this.lastMotionKey = key;
    emit('runtime.motion', st);
  }

  /**
   * Về gốc lift của follower; chỉ khi `idle` hoặc `teleop`. Giữa `teleop`: tạm dừng vòng (đế 0 trước), chạy về gốc độc
   * chiếm bus follower, rồi chạy tiếp; đích lift lấy lại theo độ cao đọc mới. Hạn: `lift.homingTimeoutMs` cộng 1 s cho
   * gói tin (thiết bị tự báo `hal.lift_homing_timeout` trước mốc đó); giữa `teleop` quá mốc đó thì phiên lỗi với mã này.
   */
  homeLift(): Promise<void> {
    return this.op.run(async () => {
      this.assertNotEstopping('homeLift');
      this.machine.require(['idle', 'teleop'], 'homeLift');
      const f = this.slot('follower');
      const lift = f.plugin.capabilities.lift;
      if (!lift || typeof f.device.homeLift !== 'function') {
        throw failure('runtime.invalid_argument', `follower ${f.plugin.type} không khai lift`, {
          field: 'lift',
          type: f.plugin.type,
        });
      }
      const dev = f.device;
      const ms = lift.homingTimeoutMs + 1000;
      const clock = this.deps.clock;
      const TIMEOUT = Symbol('timeout');
      this.liftHoming = true;
      this.publishMotion();
      try {
        const s = this.session;
        const run =
          s && this.machine.state === 'teleop'
            ? s.control.pauseFor((d) => d.homeLift!(), ms)
            : f.mutex.run(() => dev.homeLift!());
        run.catch(() => undefined);
        const r = await Promise.race([run, clock.sleepUntil(clock.now() + ms).then(() => TIMEOUT)]);
        if (r === TIMEOUT) {
          throw failure('hal.lift_homing_timeout', `về gốc lift quá ${ms} ms`, { timeoutMs: ms });
        }
      } catch (e) {
        const err = toContractError(e);
        // Tạm dừng quá hạn: vòng đã lỗi với chính lỗi này (`onLoopFault` đã báo), không báo lần hai.
        if (!(err.detail?.['paused'] === true && this.machine.state === 'fault'))
          this.emitError(err);
        this.liftHoming = false;
        this.publishMotion(err);
        throw e;
      }
      this.liftHoming = false;
      this.publishMotion();
    });
  }

  // ---------- leader thứ hai (C5 `RuntimeSecondLeaderApi`, gói hai leader) ----------

  /**
   * Nối leader thứ hai kèm calibration (dùng như `useCalibration`, không ghi gì xuống servo); chỉ khi `idle`. Loại phải
   * trùng leader thứ nhất nếu đã nối. Lệch servo: `hal.calibration_mismatch`, ngắt lại, không nối. Leader thứ hai không
   * bao giờ được bật torque.
   */
  connectSecondLeader(req: SecondLeaderConnectRequest): Promise<ArmInfo> {
    return this.op.run(async () => {
      this.assertNotEstopping('connectSecondLeader');
      this.machine.require(['idle'], 'connectSecondLeader');
      if (this.second || this.secondConnecting) {
        throw failure('runtime.busy', 'đã có leader thứ hai', { role: SECOND_LEADER });
      }
      const plugin = this.deps.plugins[req.type];
      if (!plugin) {
        throw failure('runtime.invalid_argument', `không có plugin ${req.type}`, {
          type: req.type,
        });
      }
      const first = this.arms.get('leader');
      if (first && first.plugin.type !== req.type) {
        throw failure(
          'runtime.invalid_argument',
          `leader thứ hai (${req.type}) phải cùng loại leader thứ nhất (${first.plugin.type})`,
          { field: 'type', type: req.type },
        );
      }
      if (plugin.pluginApiVersion !== PLUGIN_API_VERSION) {
        throw failure(
          'hal.plugin_api_version',
          `plugin ${req.type} dùng API ${String(plugin.pluginApiVersion)}`,
        );
      }
      if (plugin.capabilities.calibrationFormat !== undefined) {
        throw failure('runtime.invalid_argument', 'leader thứ hai phải dùng calibration LeRobot', {
          field: 'calibration',
          type: req.type,
        });
      }
      for (const bus of plugin.capabilities.buses) {
        if (!req.buses[bus]) {
          throw failure('runtime.invalid_argument', `thiếu bus ${bus} cho ${req.type}`, { bus });
        }
      }
      // Hai leader trỏ cùng một cổng: hai đối tượng bus tranh nhau một cổng, số đọc lẫn lộn; từ chối.
      const want = portsOf(req.buses);
      for (const a of this.arms.values()) {
        const shared = want.filter((p) => a.ports?.includes(p));
        if (shared.length > 0) {
          throw failure(
            'runtime.invalid_argument',
            `leader thứ hai dùng chung cổng ${shared.join(', ')} với tay ${a.role}`,
            { field: 'buses', role: a.role },
          );
        }
      }
      if (new Set(want).size !== want.length) {
        throw failure('runtime.invalid_argument', 'hai bus của leader thứ hai trỏ cùng một cổng', {
          field: 'buses',
        });
      }
      this.secondConnecting = true;
      try {
        const device = await this.openArm(
          { role: 'leader', type: req.type, buses: req.buses },
          plugin,
        );
        const slot: ArmSlot = {
          role: 'leader',
          plugin,
          device,
          mutex: new Mutex(),
          torque: false,
          calibration: null,
          deviceCalibration: null,
          ports: want,
        };
        try {
          await this.devOp(slot, 'useCalibration', () => device.useCalibration(req.calibration));
          slot.calibration = structuredClone(req.calibration);
          slot.torque = await this.devOp(slot, 'readTorque', () => device.readTorque());
        } catch (e) {
          void device.disconnect().catch(() => undefined);
          throw e;
        }
        this.second = slot;
        if (this.latched || this.estopActive) await this.estopLateArm(slot);
        return this.info(slot);
      } finally {
        this.secondConnecting = false;
      }
    });
  }

  /** Ngắt leader thứ hai; đang có phiên dùng nó: `runtime.busy`. Chưa nối: không lỗi. */
  disconnectSecondLeader(): Promise<void> {
    return this.op.run(async () => {
      this.assertNotEstopping('disconnectSecondLeader');
      const slot = this.second;
      if (!slot) return;
      if (this.session?.usesSecond) {
        throw failure('runtime.busy', 'phiên đang dùng leader thứ hai', { role: SECOND_LEADER });
      }
      try {
        await this.devOp(slot, 'disconnect', () => slot.device.disconnect());
      } finally {
        this.second = null;
      }
    });
  }

  getSecondLeader(): Promise<ArmInfo | null> {
    return Promise.resolve(this.second ? this.info(this.second) : null);
  }

  diagnoseSecondLeader(): Promise<readonly Diagnostic[]> {
    return this.op.run(async () => {
      this.assertNotEstopping('diagnoseSecondLeader');
      const slot = this.second;
      if (!slot)
        throw failure('runtime.invalid_state', 'chưa nối leader thứ hai', { role: SECOND_LEADER });
      if (isLoopState(this.machine.state)) {
        throw failure('runtime.busy', 'đang có phiên điều khiển', { state: this.machine.state });
      }
      return this.devOp(slot, 'diagnose', () => slot.device.diagnose());
    });
  }

  // ---------- calibrate (C5 v0.1) ----------

  listCalibrationSteps(role: ArmRole): Promise<readonly CalibrationStep[]> {
    return Promise.resolve().then(() => this.slot(role).plugin.calibration.steps);
  }

  private requireCal(role: ArmRole): CalibrationRun {
    const cal = this.cal;
    if (this.machine.state !== 'calibrate' || !cal || cal.slot.role !== role || cal.aborting) {
      throw failure('runtime.invalid_state', `không có phiên calibrate của ${role}`, {
        role,
        state: this.machine.state,
      });
    }
    return cal;
  }

  runCalibrationStep(p: { readonly role: ArmRole; readonly stepId: string }): Promise<void> {
    return this.op.run(async () => {
      const slot = this.slot(p.role);
      const proc = slot.plugin.calibration;
      const idx = proc.steps.findIndex((s) => s.id === p.stepId);
      const step = proc.steps[idx];
      if (!step)
        throw failure('runtime.invalid_argument', `không có bước ${p.stepId}`, {
          stepId: p.stepId,
        });

      let cal: CalibrationRun;
      if (idx === 0) {
        // HAL chụp `read_calibration` ở bước đầu; runtime chỉ giữ trạng thái phiên.
        this.assertNotEstopping('calibrate');
        this.machine.require(['idle'], 'calibrate');
        cal = {
          slot,
          next: 0,
          recording: null,
          aborting: null,
          previous: slot.calibration,
          previousDevice: slot.deviceCalibration,
          restorePending: false,
        };
        this.cal = cal;
        // HAL bỏ calibration đang dùng ở bước đặt giữa (`reset_calibration`); từ đây coi như chưa có.
        slot.calibration = null;
        slot.deviceCalibration = null;
        this.machine.enter('calibrate');
      } else {
        cal = this.requireCal(p.role);
        if (cal.recording) {
          throw failure('runtime.invalid_state', 'đang ghi biên độ, dừng trước khi sang bước khác');
        }
        const rerun = idx === cal.next - 1 && step.kind === 'record_range';
        if (idx !== cal.next && !rerun) {
          throw failure('runtime.invalid_state', `bước ${p.stepId} sai thứ tự`, {
            stepId: p.stepId,
            expected: proc.steps[cal.next]?.id ?? '(finish)',
          });
        }
      }

      if (step.kind === 'record_range') {
        await this.startRange(cal, step.id);
        cal.next = idx + 1;
        return;
      }
      try {
        await this.devOp(slot, `bước ${step.id}`, () => proc.runStep(slot.device, step.id));
      } catch (e) {
        const err = toContractError(e);
        await this.abortCalibration(err, 'idle');
        // giữ `detail` của HAL (vd. `motor` của servo lệch zero) để UI nêu đúng servo
        throw failure(err.code, err.message, err.detail);
      }
      cal.next = idx + 1;
    });
  }

  private emitRange(role: ArmRole, motors: RangeMotors): void {
    this.deps.emit('runtime.calibration.range', {
      role,
      t: wallTime(this.deps.clock),
      motors,
    });
  }

  private async startRange(cal: CalibrationRun, stepId: string): Promise<void> {
    const { slot } = cal;
    const clock = this.deps.clock;
    const minGap = this.periodUi;
    let markStarted: () => void = () => undefined;
    const started = new Promise<void>((r) => {
      markStarted = r;
    });
    const rec: RangeRecording = {
      promise: Promise.resolve(),
      latest: null,
      lastEmit: -Infinity,
      stopping: false,
      settled: false,
    };
    const onRange = (motors: RangeMotors): void => {
      if (rec.settled) return;
      rec.latest = motors;
      const now = clock.now();
      // Đã yêu cầu dừng: lần gọi cuối của HAL chỉ cập nhật số liệu, sự kiện cuối gửi ở settleRange.
      if (!rec.stopping && now - rec.lastEmit >= minGap) {
        rec.lastEmit = now;
        this.emitRange(slot.role, motors);
      }
      markStarted();
    };
    const hooks: CalibrationStepHooks = { onRange };
    const promise = slot.mutex.run(() =>
      slot.plugin.calibration.runStep(slot.device, stepId, hooks),
    );
    (rec as { promise: Promise<void> }).promise = promise;
    cal.recording = rec;
    promise.then(
      () => {
        if (cal.recording === rec && !rec.stopping) {
          // Bước tự kết thúc (không qua stop): coi như đã dừng.
          this.settleRange(cal, rec);
        }
      },
      (e: unknown) => {
        if (cal.recording === rec && !rec.stopping) {
          this.settleRange(cal, rec);
          void this.abortCalibration(toContractError(e), 'idle');
        }
      },
    );
    let failed: unknown = null;
    await Promise.race([
      started,
      promise.catch((e: unknown) => {
        failed = e;
      }),
      clock.sleepUntil(clock.now() + 1000 / (this.deps.options?.uiHz ?? 30)),
    ]);
    if (failed !== null) {
      const err = toContractError(failed);
      throw failure(err.code, err.message);
    }
  }

  /** Gửi sự kiện cuối và gỡ bản ghi biên độ. */
  private settleRange(cal: CalibrationRun, rec: RangeRecording): void {
    if (rec.settled) return;
    rec.settled = true;
    if (cal.recording === rec) cal.recording = null;
    this.emitRange(cal.slot.role, rec.latest ?? {});
  }

  stopCalibrationRange(role: ArmRole): Promise<void> {
    const cal = this.cal;
    if (!cal || cal.slot.role !== role || !cal.recording) return Promise.resolve();
    return this.stopRange(cal, cal.recording, true);
  }

  private async stopRange(
    cal: CalibrationRun,
    rec: RangeRecording,
    rethrow: boolean,
  ): Promise<void> {
    if (!rec.stopping) {
      rec.stopping = true;
      await cal.slot.plugin.calibration.stopRecording(cal.slot.device);
    }
    try {
      await rec.promise;
    } catch (e) {
      this.settleRange(cal, rec);
      if (rethrow) {
        const err = toContractError(e);
        await this.abortCalibration(err, 'idle');
        throw failure(err.code, err.message);
      }
      return;
    }
    this.settleRange(cal, rec);
  }

  finishCalibration(role: ArmRole): Promise<LeRobotCalibration> {
    return this.op.run(async () => {
      const armed = this.arms.get(role);
      if (armed && isDeviceFormat(armed)) throw wrongCalibrationKind(armed, 'finishCalibration');
      const cal = this.requireCal(role);
      const { slot } = cal;
      const proc = slot.plugin.calibration;
      if (cal.recording)
        throw failure('runtime.invalid_state', 'đang ghi biên độ, dừng trước khi kết thúc');
      if (cal.next < proc.steps.length) {
        throw failure('runtime.invalid_state', 'chưa chạy hết các bước', {
          expected: proc.steps[cal.next]?.id ?? '',
        });
      }
      // HAL tính và ghi calibration xuống servo trong `finish`; runtime không ghi lần hai.
      let c: LeRobotCalibration;
      try {
        c = await this.devOp(slot, 'finish', () => proc.finish(slot.device));
      } catch (e) {
        const err = toContractError(e);
        // Dữ liệu không hợp lệ (min == max): HAL chưa ghi gì, phiên còn để ghi lại biên độ hoặc huỷ.
        // Giữ `detail` của HAL (ví dụ `motors`: khớp min = max) để UI nêu tên khớp.
        if (err.code === 'hal.calibration_invalid')
          throw failure(err.code, err.message, err.detail);
        // Lỗi khác: HAL đã ghi lại bản chụp; gọi cancel (idempotent) để chắc chắn rồi kết thúc phiên.
        await this.abortCalibration(err, 'idle');
        throw failure(err.code, err.message, err.detail);
      }
      this.cal = null;
      slot.calibration = c;
      this.machine.enter('idle');
      // Như LeRobot (`calibrate()` rồi `configure()`): cấu hình lại servo. Lỗi ở đây không làm mất kết quả
      // calibrate (đã ghi xuống servo); báo `runtime.error`, lần mở phiên sau gọi lại `configure`.
      try {
        await this.configureArms([slot]);
      } catch (e) {
        const err = toContractError(e);
        // `runtime.estop_incomplete` đã phát kèm `fault` trong configureArms.
        if (err.code !== 'runtime.estop_incomplete') this.emitError(err);
      }
      return c;
    });
  }

  cancelCalibration(role: ArmRole): Promise<void> {
    const cal = this.cal;
    if (!cal || cal.slot.role !== role) return Promise.resolve();
    if (cal.aborting) return cal.aborting.then(() => undefined);
    return this.abortCalibration(null, 'idle').then((err) => {
      if (err) throw failure(err.code, err.message);
    });
  }

  /**
   * Huỷ phiên calibrate: dừng ghi biên độ nếu đang ghi, gọi `procedure.cancel` (HAL ghi lại bản chụp),
   * về `next`. `cancel` lỗi thì vào `fault` (trừ khi đang `estopped`) và trả lỗi đó. Gọi lại khi đang huỷ thì
   * trả cùng promise.
   */
  private abortCalibration(
    error: ContractError | null,
    next: 'idle' | 'estopped',
  ): Promise<ContractError | null> {
    const cal = this.cal;
    if (!cal) return Promise.resolve(null);
    if (cal.aborting) return cal.aborting;
    const run = async (): Promise<ContractError | null> => {
      const rec = cal.recording;
      if (rec) {
        const clock = this.deps.clock;
        await Promise.race([
          this.stopRange(cal, rec, false).catch(() => undefined),
          clock.sleepUntil(clock.now() + 1000),
        ]);
        this.settleRange(cal, rec);
      }
      let restoreErr: ContractError | null = null;
      try {
        await this.devOp(cal.slot, 'huỷ calibrate', () =>
          cal.slot.plugin.calibration.cancel(cal.slot.device),
        );
      } catch (e) {
        restoreErr = toContractError(e);
      }
      if (restoreErr?.code === 'bus.halted') {
        // Bus đang chốt dừng khẩn: giữ phiên calibrate để `reset` ghi lại bản chụp sau `resume()`.
        cal.restorePending = true;
        cal.aborting = null;
        // Phát lại trạng thái hiện tại kèm cờ để UI cảnh báo calibrate đang dở.
        this.deps.emit('runtime.state', this.statePayload(this.machine.state));
        return null;
      }
      if (this.cal === cal) this.cal = null;
      const prevDoc = cal.previousDevice;
      const dev = cal.slot.device;
      if (!restoreErr && prevDoc && this.arms.get(cal.slot.role) === cal.slot) {
        // Tay định dạng riêng: không ghi EEPROM; dùng lại bản trước nếu thiết bị còn nhận (đọc lại vị trí).
        try {
          if (!dev.useDeviceCalibration) throw new Error('thiếu useDeviceCalibration');
          const use = dev.useDeviceCalibration.bind(dev);
          await this.devOp(cal.slot, 'useDeviceCalibration', () => use(prevDoc));
          cal.slot.deviceCalibration = prevDoc;
        } catch {
          cal.slot.deviceCalibration = null;
        }
      } else if (!restoreErr && cal.previous && this.arms.get(cal.slot.role) === cal.slot) {
        // Bản chụp đã ghi lại: dùng lại calibration trước đó nếu vẫn trùng servo.
        const prev = cal.previous;
        try {
          await this.devOp(cal.slot, 'useCalibration', () => cal.slot.device.useCalibration(prev));
          cal.slot.calibration = prev;
        } catch {
          cal.slot.calibration = null;
        }
      }
      // Thao tác bị dừng khẩn cắt ngang (`bus.halted`): không phải lỗi của người dùng, không báo.
      if (error && error.code !== 'bus.halted') this.emitError(error);
      if (restoreErr) {
        this.emitError(restoreErr);
        this.enterFault(restoreErr);
      } else if (next === 'idle' && this.machine.state === 'calibrate') {
        this.machine.enter('idle', error ?? undefined);
      }
      return restoreErr;
    };
    cal.aborting = run();
    return cal.aborting;
  }

  applyCalibration(p: {
    readonly role: ArmRole;
    readonly calibration: LeRobotCalibration;
  }): Promise<void> {
    return this.op.run(async () => {
      this.assertNotEstopping('applyCalibration');
      this.machine.require(['idle'], 'applyCalibration');
      const slot = this.slot(p.role);
      if (isDeviceFormat(slot)) throw wrongCalibrationKind(slot, 'applyCalibration');
      const diags = slot.plugin.calibration.validate(p.calibration);
      const bad = diags.find((d) => d.level === 'error');
      if (bad) {
        throw failure('hal.calibration_invalid', 'calibration không hợp lệ cho loại tay này', {
          motor: bad.motor ?? '',
          code: bad.code ?? '',
        });
      }
      // HAL từ chối khi còn motor bật torque (`hal.torque_on`): chuyển tiếp nguyên mã cho UI nhắc tắt lực.
      await this.devOp(slot, 'applyCalibration', () => slot.device.applyCalibration(p.calibration));
      slot.calibration = p.calibration;
    });
  }

  /**
   * Dùng một calibration (thường là file) để quy đổi khi trùng servo (C4 `useCalibration`, như
   * `is_calibrated` của LeRobot); không ghi gì. Lệch: `hal.calibration_mismatch`, calibration đang dùng giữ
   * nguyên. C5 `useCalibration`: UI gọi lúc kết nối, sau khi hỏi người dùng (PLAN 3.6 mục 2). Không chạy khi
   * đang có phiên điều khiển hoặc đang calibrate tay này.
   */
  useCalibration(p: {
    readonly role: ArmRole;
    readonly calibration: LeRobotCalibration;
  }): Promise<void> {
    return this.op.run(async () => {
      this.assertNotEstopping('useCalibration');
      const slot = this.slot(p.role);
      if (isDeviceFormat(slot)) throw wrongCalibrationKind(slot, 'useCalibration');
      if (isLoopState(this.machine.state)) {
        throw failure('runtime.busy', 'đang có phiên điều khiển', { state: this.machine.state });
      }
      if (this.cal?.slot === slot) {
        throw failure('runtime.invalid_state', 'đang calibrate tay này', { role: p.role });
      }
      await this.devOp(slot, 'useCalibration', () => slot.device.useCalibration(p.calibration));
      slot.calibration = p.calibration;
    });
  }

  readCalibration(role: ArmRole): Promise<LeRobotCalibration> {
    return this.op.run(() => {
      this.assertNotEstopping('readCalibration');
      const slot = this.slot(role);
      if (isLoopState(this.machine.state)) {
        throw failure('runtime.busy', 'đang có phiên điều khiển', { state: this.machine.state });
      }
      if (this.cal?.slot === slot && this.cal.recording) {
        throw failure('runtime.busy', 'đang ghi biên độ', { role });
      }
      return this.readCalibrationOf(slot);
    });
  }
  // ---------- C5 RuntimeDeviceApi (calibration định dạng riêng, PLAN 3.15 mục C.4) ----------

  /** Mô tả tay đang kết nối, chép từ plugin (JSON thuần, qua được RPC); chưa kết nối: `null`. Không chạm thiết bị. */
  describeArm(role: ArmRole): Promise<ArmDescription | null> {
    const slot = this.arms.get(role);
    if (!slot) return Promise.resolve(null);
    const { plugin } = slot;
    return Promise.resolve(
      structuredClone({
        role,
        type: plugin.type,
        joints: plugin.joints,
        auxServos: plugin.auxServos ?? [],
        capabilities: plugin.capabilities,
      }),
    );
  }

  /**
   * Kết thúc calibrate bằng `finishDevice` (không ghi EEPROM), dùng luôn bản đó; phiên về `idle`, rồi `configure`
   * như sau `finishCalibration`. Số đo sai (`hal.calibration_invalid`): phiên calibrate còn nguyên.
   */
  finishDeviceCalibration(role: ArmRole): Promise<DeviceCalibrationDoc> {
    return this.op.run(async () => {
      const armed = this.arms.get(role);
      if (armed && !isDeviceFormat(armed))
        throw wrongCalibrationKind(armed, 'finishDeviceCalibration');
      const cal = this.requireCal(role);
      const { slot } = cal;
      const proc = slot.plugin.calibration;
      if (cal.recording)
        throw failure('runtime.invalid_state', 'đang ghi biên độ, dừng trước khi kết thúc');
      if (cal.next < proc.steps.length) {
        throw failure('runtime.invalid_state', 'chưa chạy hết các bước', {
          expected: proc.steps[cal.next]?.id ?? '',
        });
      }
      const finish = proc.finishDevice?.bind(proc);
      if (!finish) throw wrongCalibrationKind(slot, 'finishDeviceCalibration');
      let doc: DeviceCalibrationDoc;
      try {
        doc = await this.devOp(slot, 'finishDevice', () => finish(slot.device));
      } catch (e) {
        const err = toContractError(e);
        if (err.code === 'hal.calibration_invalid')
          throw failure(err.code, err.message, err.detail);
        await this.abortCalibration(err, 'idle');
        throw failure(err.code, err.message, err.detail);
      }
      if (
        doc.format !== slot.plugin.capabilities.calibrationFormat ||
        doc.robotType !== slot.plugin.type
      ) {
        // HAL trả bản sai loại: không dùng, huỷ phiên như lỗi thiết bị.
        const err: ContractError = {
          code: 'hal.calibration_invalid',
          message: `finishDevice trả ${doc.format}/${doc.robotType}, cần ${String(
            slot.plugin.capabilities.calibrationFormat,
          )}/${slot.plugin.type}`,
          detail: { field: 'calibration' },
        };
        await this.abortCalibration(err, 'idle');
        throw new RuntimeFailure(err);
      }
      const kept = structuredClone(doc);
      this.cal = null;
      slot.deviceCalibration = kept;
      this.machine.enter('idle');
      try {
        await this.configureArms([slot]);
      } catch (e) {
        const err = toContractError(e);
        if (err.code !== 'runtime.estop_incomplete') this.emitError(err);
      }
      return structuredClone(kept);
    });
  }

  /**
   * Dùng một calibration định dạng riêng qua `ArmDevice.useDeviceCalibration` (không ghi EEPROM). Kiểm trước, không
   * chạm thiết bị: sai loại tay, sai `format` hay `robotType`, dữ liệu không phải bảng số, `validateDevice` báo lỗi:
   * `runtime.invalid_argument` (`detail.field = 'calibration'`). HAL ném `hal.calibration_invalid` cũng thành mã đó
   * (LOG-GD0 (c)); `hal.calibration_mismatch` giữ nguyên. Lỗi thì bản đang dùng giữ nguyên.
   */
  useDeviceCalibration(p: {
    readonly role: ArmRole;
    readonly calibration: DeviceCalibrationDoc;
  }): Promise<void> {
    return this.op.run(async () => {
      this.assertNotEstopping('useDeviceCalibration');
      const slot = this.slot(p.role);
      if (!isDeviceFormat(slot)) throw wrongCalibrationKind(slot, 'useDeviceCalibration');
      if (isLoopState(this.machine.state)) {
        throw failure('runtime.busy', 'đang có phiên điều khiển', { state: this.machine.state });
      }
      if (this.cal?.slot === slot) {
        throw failure('runtime.invalid_state', 'đang calibrate tay này', { role: p.role });
      }
      const doc = p.calibration;
      const invalid = (message: string, extra: Record<string, string> = {}): RuntimeFailure =>
        failure('runtime.invalid_argument', message, {
          field: 'calibration',
          role: p.role,
          ...extra,
        });
      const fmt = slot.plugin.capabilities.calibrationFormat;
      if (typeof doc !== 'object' || doc === null)
        throw invalid('calibration không phải đối tượng');
      if (doc.format !== fmt) throw invalid(`format ${String(doc.format)} khác ${String(fmt)}`);
      if (doc.robotType !== slot.plugin.type) {
        throw invalid(`robotType ${String(doc.robotType)} khác ${slot.plugin.type}`);
      }
      if (!plainNumberTable(doc.servos))
        throw invalid('servos phải là bảng số hữu hạn theo tên servo');
      const diag = slot.plugin.calibration.validateDevice?.(doc) ?? [];
      const bad = diag.find((d) => d.level === 'error');
      if (bad) {
        throw invalid('calibration không hợp lệ cho loại tay này', {
          motor: bad.motor ?? '',
          code: bad.code ?? '',
        });
      }
      const dev = slot.device;
      if (!dev.useDeviceCalibration) throw wrongCalibrationKind(slot, 'useDeviceCalibration');
      const use = dev.useDeviceCalibration.bind(dev);
      const copy = structuredClone(doc);
      try {
        await this.devOp(slot, 'useDeviceCalibration', () => use(copy));
      } catch (e) {
        const err = toContractError(e);
        if (err.code === 'hal.calibration_invalid') {
          throw invalid(
            err.message,
            err.detail?.['motor'] !== undefined ? { motor: String(err.detail['motor']) } : {},
          );
        }
        if (err.code === 'hal.torque_on') {
          // Servo đang giữ lực: đổi quy đổi sẽ đổi nghĩa của Goal đang giữ. Runtime không tự tắt torque (tay sẽ rơi);
          // trả lỗi kèm vai trò để UI nhắc người dùng đỡ tay rồi tắt torque.
          throw failure(
            'hal.torque_on',
            `tắt torque tay ${p.role} trước khi nạp lại calibration (${err.message})`,
            { ...err.detail, role: p.role },
          );
        }
        throw e;
      }
      slot.deviceCalibration = copy;
    });
  }

  /** Calibration định dạng riêng đang dùng của tay này (bản chép); chưa có hoặc chưa kết nối: `null`. */
  getDeviceCalibration(role: ArmRole): Promise<DeviceCalibrationDoc | null> {
    const doc = this.arms.get(role)?.deviceCalibration ?? null;
    return Promise.resolve(doc === null ? null : structuredClone(doc));
  }
}

/** `servos` của `DeviceCalibrationDoc`: bảng theo tên servo, mỗi mục một bảng số hữu hạn. */
function plainNumberTable(v: unknown): boolean {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false;
  for (const row of Object.values(v as Record<string, unknown>)) {
    if (typeof row !== 'object' || row === null || Array.isArray(row)) return false;
    for (const x of Object.values(row as Record<string, unknown>)) {
      if (typeof x !== 'number' || !Number.isFinite(x)) return false;
    }
  }
  return true;
}
