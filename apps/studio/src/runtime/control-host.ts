// SPDX-License-Identifier: Apache-2.0
// Phần phục vụ RPC của control.worker (WP-U02a): nhận hàm dựng runtime, không tự chọn runtime nào. Runtime thật
// (`createControlRuntime` của `@faibotic/runtime/worker`) hay bản giả do file vào của worker truyền.
import {
  DEFAULT_MOTION_KEYMAP,
  type ArmRole,
  type MotionConfig,
  type MotionStatus,
  type PolicyStatus,
  type RpcEmitter,
  type RpcHandlers,
  type RuntimeDeviceApi,
  type RuntimeMotionApi,
  type RuntimeRolloutApi,
  type RuntimeSecondLeaderApi,
} from '@faibotic/contracts';
import { RpcError } from './rpc-error.ts';
import type { Endpoint } from './endpoint.ts';
import { serveRpc } from './rpc-host.ts';
import {
  DEVICE_SIM_FAULTS,
  type BaseControlApi,
  type ControlEvents,
  type ControlMethods,
  type CreateControlRuntime,
  type SimFault,
  type StudioSimFault,
} from './session.ts';

export const ROLLOUT_KEYS = [
  'loadPolicy',
  'unloadPolicy',
  'getPolicy',
  'startRollout',
  'getRollout',
] as const satisfies readonly (keyof RuntimeRolloutApi)[];

/**
 * Phần rollout (C5 `RuntimeRolloutApi`) của runtime. Runtime chưa cài phần này thì mọi lệnh nạp và chạy bị từ chối
 * bằng `policy.not_loaded` (không chạm thiết bị), `getPolicy` trả `empty`, `getRollout` trả `null`. Nhận diện
 * bằng `loadPolicy`: runtime cũ có `startRollout` khác chữ ký (nội bộ, WP-504), không được gọi nhầm.
 */
export function rolloutOf(runtime: object): RuntimeRolloutApi {
  const r = runtime as Partial<Record<keyof RuntimeRolloutApi, unknown>>;
  if (ROLLOUT_KEYS.every((k) => typeof r[k] === 'function')) {
    const api = runtime as RuntimeRolloutApi;
    return {
      loadPolicy: (p) => api.loadPolicy(p),
      unloadPolicy: () => api.unloadPolicy(),
      getPolicy: () => api.getPolicy(),
      startRollout: (p) => api.startRollout(p),
      getRollout: () => api.getRollout(),
    };
  }
  const empty = (): PolicyStatus => ({
    phase: 'empty',
    t: performance.timeOrigin + performance.now(),
    repo: null,
    revision: null,
  });
  const refuse = (): Promise<never> =>
    Promise.reject(new RpcError('policy.not_loaded', 'runtime chưa có phần rollout (C5)'));
  return {
    loadPolicy: refuse,
    unloadPolicy: () => Promise.resolve(),
    getPolicy: () => Promise.resolve(empty()),
    startRollout: refuse,
    getRollout: () => Promise.resolve(null),
  };
}

export const DEVICE_KEYS = [
  'describeArm',
  'finishDeviceCalibration',
  'useDeviceCalibration',
  'getDeviceCalibration',
] as const satisfies readonly (keyof RuntimeDeviceApi)[];

/**
 * Phần thiết bị có calibration định dạng riêng (C5 `RuntimeDeviceApi`, PLAN 3.15 mục C.4). Runtime chưa cài phần
 * này (trước khi lane m1-runtime gộp): `describeArm` và `getDeviceCalibration` trả `null` (Platform coi tay là kiểu
 * LeRobot như trước), hai lệnh còn lại bị từ chối bằng `runtime.invalid_argument` (`detail.field = 'calibration'`)
 * như khi gọi nhầm loại, không chạm thiết bị.
 */
export function deviceOf(runtime: object): RuntimeDeviceApi {
  const r = runtime as Partial<Record<keyof RuntimeDeviceApi, unknown>>;
  if (DEVICE_KEYS.every((k) => typeof r[k] === 'function')) {
    const api = runtime as RuntimeDeviceApi;
    return {
      describeArm: (p) => api.describeArm(p),
      finishDeviceCalibration: (p) => api.finishDeviceCalibration(p),
      useDeviceCalibration: (p) => api.useDeviceCalibration(p),
      getDeviceCalibration: (p) => api.getDeviceCalibration(p),
    };
  }
  const refuse = (): Promise<never> =>
    Promise.reject(
      new RpcError(
        'runtime.invalid_argument',
        'runtime chưa có phần calibration định dạng riêng (C5 RuntimeDeviceApi)',
        false,
        { field: 'calibration' },
      ),
    );
  return {
    describeArm: () => Promise.resolve(null),
    finishDeviceCalibration: refuse,
    useDeviceCalibration: refuse,
    getDeviceCalibration: () => Promise.resolve(null),
  };
}

export const MOTION_KEYS = [
  'setMotionCommand',
  'setMotionConfig',
  'getMotionConfig',
  'getMotion',
  'homeLift',
] as const satisfies readonly (keyof RuntimeMotionApi)[];

/** Cấu hình nguồn lệnh khi runtime chưa có phần này: bảng phím LeKiwi, ba mức tốc độ đề xuất. */
export const FALLBACK_MOTION_CONFIG: MotionConfig = {
  keymap: DEFAULT_MOTION_KEYMAP,
  speedLevels: [
    { linearMps: 0.1, angularDps: 30 },
    { linearMps: 0.2, angularDps: 60 },
    { linearMps: 0.3, angularDps: 90 },
  ],
  liftMmPerS: 150,
  resendMs: 50,
};

/**
 * Nguồn lệnh từ UI (C5 `RuntimeMotionApi`, bản gọn). Runtime chưa cài phần này (trước khi lane runtime của bản gọn
 * gộp): mọi lệnh bị bỏ (`accepted: false`), trạng thái báo đế khoá `no_base` và lift `none`, `homeLift` bị từ chối
 * bằng `runtime.invalid_argument`. Không chạm thiết bị.
 */
export function motionOf(runtime: object): RuntimeMotionApi {
  const r = runtime as Partial<Record<keyof RuntimeMotionApi, unknown>>;
  if (MOTION_KEYS.every((k) => typeof r[k] === 'function')) {
    const api = runtime as RuntimeMotionApi;
    return {
      setMotionCommand: (c) => api.setMotionCommand(c),
      setMotionConfig: (c) => api.setMotionConfig(c),
      getMotionConfig: () => api.getMotionConfig(),
      getMotion: () => api.getMotion(),
      homeLift: () => api.homeLift(),
    };
  }
  const status = (): MotionStatus => ({
    t: performance.timeOrigin + performance.now(),
    baseLocked: 'no_base',
    lift: 'none',
    activeSource: null,
    jogging: [],
    ceiling: null,
  });
  return {
    setMotionCommand: () => Promise.resolve({ accepted: false }),
    setMotionConfig: () => Promise.resolve(),
    getMotionConfig: () => Promise.resolve(FALLBACK_MOTION_CONFIG),
    getMotion: () => Promise.resolve(status()),
    homeLift: () =>
      Promise.reject(
        new RpcError(
          'runtime.invalid_argument',
          'runtime chưa có phần lift (C5 RuntimeMotionApi)',
          false,
          {
            field: 'lift',
          },
        ),
      ),
  };
}

export const SECOND_LEADER_KEYS = [
  'connectSecondLeader',
  'disconnectSecondLeader',
  'getSecondLeader',
  'diagnoseSecondLeader',
] as const satisfies readonly (keyof RuntimeSecondLeaderApi)[];

/**
 * Leader thứ hai (C5 `RuntimeSecondLeaderApi`, gói hai leader). Runtime chưa cài: nối bị từ chối bằng
 * `runtime.invalid_argument`, `getSecondLeader` trả `null`.
 */
export function secondLeaderOf(runtime: object): RuntimeSecondLeaderApi {
  const r = runtime as Partial<Record<keyof RuntimeSecondLeaderApi, unknown>>;
  if (SECOND_LEADER_KEYS.every((k) => typeof r[k] === 'function')) {
    const api = runtime as RuntimeSecondLeaderApi;
    return {
      connectSecondLeader: (p) => api.connectSecondLeader(p),
      disconnectSecondLeader: () => api.disconnectSecondLeader(),
      getSecondLeader: () => api.getSecondLeader(),
      diagnoseSecondLeader: () => api.diagnoseSecondLeader(),
    };
  }
  const refuse = (): Promise<never> =>
    Promise.reject(
      new RpcError('runtime.invalid_argument', 'runtime chưa có phần leader thứ hai', false, {
        field: 'secondLeader',
      }),
    );
  return {
    connectSecondLeader: refuse,
    disconnectSecondLeader: () => Promise.resolve(),
    getSecondLeader: () => Promise.resolve(null),
    diagnoseSecondLeader: refuse,
  };
}

const isDeviceFault = (f: StudioSimFault): boolean =>
  (DEVICE_SIM_FAULTS as readonly string[]).includes(f);

/**
 * Lỗi giả: lỗi của runtime đi thẳng; lỗi theo loại thiết bị (`DEVICE_SIM_FAULTS`) chỉ tới runtime có khai nhận
 * (bản giả của Platform, `acceptsDeviceFaults`), runtime khác từ chối bằng `runtime.invalid_argument`.
 */
function simFaultOf(
  api: BaseControlApi,
): (p: ControlMethods['simFault']['params']) => Promise<void> {
  return (p) => {
    if (!isDeviceFault(p.fault)) return api.simFault({ role: p.role, fault: p.fault as SimFault });
    const wide = api as unknown as {
      readonly acceptsDeviceFaults?: boolean;
      simFault(q: typeof p): Promise<void>;
    };
    if (wide.acceptsDeviceFaults === true) return wide.simFault(p);
    return Promise.reject(
      new RpcError('runtime.invalid_argument', `runtime chưa có lỗi giả ${p.fault}`, false, {
        field: 'fault',
      }),
    );
  };
}

/**
 * Lỗi giả riêng của M1 bản gọn ảo: runtime có `simM1LiteFault` (runtime/worker) thì chuyển thẳng; không có (bản giả)
 * thì từ chối bằng `runtime.invalid_argument`, không chạm thiết bị.
 */
export function m1LiteFaultOf(
  runtime: object,
): (p: ControlMethods['simM1LiteFault']['params']) => Promise<void> {
  const r = runtime as { simM1LiteFault?: unknown };
  if (typeof r.simM1LiteFault === 'function') {
    const api = runtime as { simM1LiteFault(q: { role: ArmRole; fault: string }): Promise<void> };
    return (p) => api.simM1LiteFault({ role: p.role, fault: p.fault });
  }
  return (p) =>
    Promise.reject(
      new RpcError('runtime.invalid_argument', `runtime chưa có lỗi giả ${p.fault}`, false, {
        field: 'fault',
      }),
    );
}

/** Bảng handler RPC trỏ vào từng phương thức của runtime và phần rollout, phần thiết bị của nó. */
export function handlersOf(
  api: BaseControlApi,
  rollout: RuntimeRolloutApi = rolloutOf(api),
  device: RuntimeDeviceApi = deviceOf(api),
  motion: RuntimeMotionApi = motionOf(api),
  second: RuntimeSecondLeaderApi = secondLeaderOf(api),
): RpcHandlers<ControlMethods> {
  return {
    setMotionCommand: (p) => motion.setMotionCommand(p),
    setMotionConfig: (p) => motion.setMotionConfig(p),
    getMotionConfig: () => motion.getMotionConfig(),
    getMotion: () => motion.getMotion(),
    homeLift: () => motion.homeLift(),
    connectSecondLeader: (p) => second.connectSecondLeader(p),
    disconnectSecondLeader: () => second.disconnectSecondLeader(),
    getSecondLeader: () => second.getSecondLeader(),
    diagnoseSecondLeader: () => second.diagnoseSecondLeader(),
    describeArm: (p) => device.describeArm(p),
    finishDeviceCalibration: (p) => device.finishDeviceCalibration(p),
    useDeviceCalibration: (p) => device.useDeviceCalibration(p),
    getDeviceCalibration: (p) => device.getDeviceCalibration(p),
    loadPolicy: (p) => rollout.loadPolicy(p),
    unloadPolicy: () => rollout.unloadPolicy(),
    getPolicy: () => rollout.getPolicy(),
    startRollout: (p) => rollout.startRollout(p),
    getRollout: () => rollout.getRollout(),
    connect: (p) => api.connect(p),
    disconnect: (p) => api.disconnect(p),
    setTorque: (p) => api.setTorque(p),
    diagnose: (p) => api.diagnose(p),
    startTeleop: (p) => api.startTeleop(p),
    stop: () => api.stop(),
    estop: () => api.estop(),
    reset: () => api.reset(),
    setSafety: (p) => api.setSafety(p),
    listCalibrationSteps: (p) => api.listCalibrationSteps(p),
    runCalibrationStep: (p) => api.runCalibrationStep(p),
    stopCalibrationRange: (p) => api.stopCalibrationRange(p),
    finishCalibration: (p) => api.finishCalibration(p),
    cancelCalibration: (p) => api.cancelCalibration(p),
    applyCalibration: (p) => api.applyCalibration(p),
    readCalibration: (p) => api.readCalibration(p),
    useCalibration: (p) => api.useCalibration(p),
    getState: () => api.getState(),
    getArm: (p) => api.getArm(p),
    simFault: simFaultOf(api),
    simM1LiteFault: m1LiteFaultOf(api),
    simPresetCalibration: (p) => api.simPresetCalibration(p),
    twinSetJoints: (p) => api.twinSetJoints(p),
    twinPlay: (p) => api.twinPlay(p),
    openDataset: (p) => api.openDataset(p),
    startRecord: (p) => api.startRecord(p),
    stopRecord: () => api.stopRecord(),
    discardEpisode: () => api.discardEpisode(),
    finalizeDataset: () => api.finalizeDataset(),
    getRecord: () => api.getRecord(),
  };
}

export function serveControl(
  endpoint: Endpoint,
  create: CreateControlRuntime,
): RpcEmitter<ControlEvents> & { stop(): void } {
  // Runtime cần hàm phát sự kiện trước khi host tồn tại: đi qua một ô giữ chỗ.
  const ref: { host?: RpcEmitter<ControlEvents> } = {};
  const runtime = create({ emit: (event, payload) => ref.host?.emit(event, payload) });
  const host = serveRpc<ControlMethods, ControlEvents>(endpoint, handlersOf(runtime));
  ref.host = host;
  return host;
}
