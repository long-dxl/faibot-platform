// SPDX-License-Identifier: Apache-2.0
// TM.1 (PLAN 3.15 mục C): hợp đồng cho tay có nhiều servo một khớp, servo phụ và calibration định dạng riêng.
// Chỉ thêm: khoá cũ của RuntimeApi, RuntimeRolloutApi, RuntimeRemotePolicyApi, ArmDevice, ArmPlugin không đổi,
// mọi trường mới ở C4 là tuỳ chọn, CONTRACTS_VERSION giữ 2, PLUGIN_API_VERSION giữ 1.
import { readFileSync } from 'node:fs';
import { describe, expect, expectTypeOf, it } from 'vitest';
import {
  NORM_MODES,
  type DeviceCalibrationDoc,
  type LeRobotCalibration,
} from '../data/calibration.ts';
import type { ErrorCodeOf } from '../infra/errors.ts';
import {
  CONTRACTS_VERSION,
  type MethodMapOf,
  type RpcClient,
  type RpcHandlers,
} from '../infra/rpc.ts';
import { HAL_ERROR_CODES } from './errors.ts';
import {
  PLUGIN_API_VERSION,
  type ArmCapabilities,
  type ArmDevice,
  type ArmPlugin,
  type CalibrationProcedure,
  type Diagnostic,
  type JointSpec,
  type ServoRef,
} from './hal.ts';
import type {
  ArmDescription,
  RuntimeApi,
  RuntimeDeviceApi,
  RuntimeEvents,
  RuntimeRemotePolicyApi,
  RuntimeRolloutApi,
  RuntimeRolloutEvents,
} from './runtime.ts';

/** Khoá bắt buộc của một kiểu (bỏ khoá `?`). */
type RequiredKeys<T> = {
  [K in keyof T]-?: object extends Pick<T, K> ? never : K;
}[keyof T];
/** Khoá tuỳ chọn của một kiểu. */
type OptionalKeys<T> = Exclude<keyof T, RequiredKeys<T>>;

describe('contracts/m1 (TM.1)', () => {
  it('phiên bản giữ nguyên: CONTRACTS_VERSION 2, PLUGIN_API_VERSION 1; NormMode không thêm', () => {
    expect(CONTRACTS_VERSION).toBe(2);
    expect(PLUGIN_API_VERSION).toBe(1);
    expect(NORM_MODES).toEqual(['degrees', 'range_m100_100', 'range_0_100']);
  });

  it('khoá của RuntimeApi, RuntimeRolloutApi, RuntimeRemotePolicyApi không đổi', () => {
    expectTypeOf<keyof RuntimeApi>().toEqualTypeOf<
      | 'connect'
      | 'disconnect'
      | 'setTorque'
      | 'diagnose'
      | 'startTeleop'
      | 'stop'
      | 'estop'
      | 'reset'
      | 'setSafety'
      | 'listCalibrationSteps'
      | 'runCalibrationStep'
      | 'stopCalibrationRange'
      | 'finishCalibration'
      | 'cancelCalibration'
      | 'applyCalibration'
      | 'useCalibration'
      | 'readCalibration'
      | 'getState'
      | 'getArm'
      | 'openDataset'
      | 'startRecord'
      | 'stopRecord'
      | 'discardEpisode'
      | 'finalizeDataset'
      | 'getRecord'
    >();
    expectTypeOf<keyof RuntimeRolloutApi>().toEqualTypeOf<
      'loadPolicy' | 'unloadPolicy' | 'getPolicy' | 'startRollout' | 'getRollout'
    >();
    expectTypeOf<keyof RuntimeRemotePolicyApi>().toEqualTypeOf<'loadRemotePolicy'>();
    // RuntimeDeviceApi không trùng tên với phần nào sẵn có.
    type Old = keyof RuntimeApi | keyof RuntimeRolloutApi | keyof RuntimeRemotePolicyApi;
    expectTypeOf<Extract<keyof RuntimeDeviceApi, Old>>().toEqualTypeOf<never>();
    // Calibrate kiểu LeRobot giữ nguyên chữ ký.
    expectTypeOf<ReturnType<RuntimeApi['finishCalibration']>>().toEqualTypeOf<
      Promise<LeRobotCalibration>
    >();
  });

  it('khoá bắt buộc của ArmDevice, ArmPlugin, JointSpec, ArmCapabilities, CalibrationProcedure không đổi; khoá mới đều tuỳ chọn', () => {
    expectTypeOf<RequiredKeys<ArmDevice>>().toEqualTypeOf<
      | 'readState'
      | 'sendAction'
      | 'setTorque'
      | 'configure'
      | 'emergencyTorqueOff'
      | 'resume'
      | 'readTorque'
      | 'applyCalibration'
      | 'readCalibration'
      | 'useCalibration'
      | 'diagnose'
      | 'lastStatus'
      | 'readTemperatures'
      | 'disconnect'
    >();
    // `homeLift`, `liftHomed` thêm ở bản gọn (lane m1lite-runtime), vẫn tuỳ chọn.
    expectTypeOf<OptionalKeys<ArmDevice>>().toEqualTypeOf<
      | 'useDeviceCalibration'
      | 'commandBounds'
      | 'clearFault'
      | 'lastRejected'
      | 'homeLift'
      | 'liftHomed'
    >();
    expectTypeOf<RequiredKeys<ArmPlugin>>().toEqualTypeOf<
      'pluginApiVersion' | 'type' | 'joints' | 'capabilities' | 'connect' | 'calibration'
    >();
    expectTypeOf<OptionalKeys<ArmPlugin>>().toEqualTypeOf<'auxServos'>();
    expectTypeOf<RequiredKeys<JointSpec>>().toEqualTypeOf<'name' | 'motorId' | 'model' | 'norm'>();
    // `command`, `key` thêm ở bản gọn (ML.1), vẫn tuỳ chọn.
    expectTypeOf<OptionalKeys<JointSpec>>().toEqualTypeOf<
      'bus' | 'servos' | 'limits' | 'locked' | 'command' | 'key'
    >();
    expectTypeOf<RequiredKeys<ArmCapabilities>>().toEqualTypeOf<
      'torqueControl' | 'autoCalibrate' | 'backdrivable' | 'buses' | 'hotIoTimeoutMs'
    >();
    // `stallWarnOnly` thêm 25/11/2026 (kẹp: OVERLOAD chỉ cảnh báo), vẫn tuỳ chọn.
    expectTypeOf<OptionalKeys<ArmCapabilities>>().toEqualTypeOf<
      'calibrationFormat' | 'base' | 'lift' | 'stallWarnOnly'
    >();
    expectTypeOf<RequiredKeys<CalibrationProcedure>>().toEqualTypeOf<
      'steps' | 'runStep' | 'stopRecording' | 'finish' | 'cancel' | 'validate'
    >();
    expectTypeOf<OptionalKeys<CalibrationProcedure>>().toEqualTypeOf<
      'finishDevice' | 'validateDevice'
    >();
    expectTypeOf<RequiredKeys<ServoRef>>().toEqualTypeOf<'name' | 'motorId' | 'model'>();
    expectTypeOf<OptionalKeys<ServoRef>>().toEqualTypeOf<'bus' | 'mirrored'>();
  });

  it('plugin viết theo hợp đồng cũ (như SO-101, fake7) vẫn gán được vào ArmPlugin', () => {
    // Bản thật của SO-101 và fake7 nằm ở @faibotic/hal (contracts không nhập hal); `pnpm typecheck` của hal
    // kiểm chúng với kiểu mới. Ở đây khoá điều tương đương: object không có trường mới nào vẫn hợp lệ.
    const procedure: CalibrationProcedure = {
      steps: [{ id: 'middle', messageKey: 'calibrate.middle', kind: 'wait_user' }],
      runStep: () => Promise.resolve(),
      stopRecording: () => Promise.resolve(),
      finish: () => Promise.resolve({}),
      cancel: () => Promise.resolve(),
      validate: () => [],
    };
    const joint: JointSpec = {
      name: 'shoulder_pan',
      motorId: 1,
      model: 'sts3215',
      norm: 'degrees',
    };
    const old: ArmPlugin = {
      pluginApiVersion: PLUGIN_API_VERSION,
      type: 'so101_follower',
      joints: [joint],
      capabilities: {
        torqueControl: false,
        autoCalibrate: false,
        backdrivable: true,
        buses: ['main'],
        hotIoTimeoutMs: 12,
      },
      connect: () => Promise.reject(new Error('không dùng')),
      calibration: procedure,
    };
    expect(old.auxServos).toBeUndefined();
    expect(old.capabilities.calibrationFormat).toBeUndefined();
    expect('finishDevice' in old.calibration).toBe(false);
  });

  it('tay nhiều servo một khớp, khớp khoá, servo phụ và calibration riêng khai được', () => {
    const servo = (name: string, motorId: number, model = 'sts3215', mirrored = false): ServoRef =>
      mirrored ? { name, motorId, model, mirrored } : { name, motorId, model };
    const shoulder: JointSpec = {
      name: 'left_shoulder',
      motorId: 1,
      model: 'sts3095',
      norm: 'degrees',
      servos: [servo('left_shoulder', 1, 'sts3095'), servo('left_shoulder_b', 17, 'sts3095', true)],
      limits: { min: -90, max: 90 },
    };
    const lift: JointSpec = {
      name: 'lift',
      motorId: 16,
      model: 'sts3095',
      norm: 'range_0_100',
      locked: true,
    };
    const wheels = [servo('wheel_0', 13), servo('wheel_1', 14), servo('wheel_2', 15)];
    const caps: ArmCapabilities = {
      torqueControl: false,
      autoCalibrate: false,
      backdrivable: true,
      buses: ['main'],
      hotIoTimeoutMs: 12,
      calibrationFormat: 'faibot-m1-calibration/1',
    };
    const desc: ArmDescription = {
      role: 'follower',
      type: 'faibot_m1',
      joints: [shoulder, lift],
      auxServos: wheels,
      capabilities: caps,
    };
    expectTypeOf(desc.joints).toEqualTypeOf<readonly JointSpec[]>();
    expectTypeOf<ArmDescription['auxServos']>().toEqualTypeOf<readonly ServoRef[]>();
    // Mô tả gửi qua RPC phải là dữ liệu thuần.
    expect(structuredClone(desc)).toEqual(desc);
  });

  it('phương thức mới của ArmDevice và CalibrationProcedure có đúng chữ ký', () => {
    type Dev = Required<ArmDevice>;
    expectTypeOf<Dev['useDeviceCalibration']>().toEqualTypeOf<
      (doc: DeviceCalibrationDoc) => Promise<void>
    >();
    expectTypeOf<ReturnType<Dev['commandBounds']>>().toEqualTypeOf<
      Readonly<Record<string, { readonly min: number; readonly max: number }>>
    >();
    expectTypeOf<Dev['clearFault']>().toEqualTypeOf<() => void>();
    expectTypeOf<Dev['lastRejected']>().toEqualTypeOf<() => readonly string[]>();
    type Proc = Required<CalibrationProcedure>;
    expectTypeOf<Proc['finishDevice']>().toEqualTypeOf<
      (device: ArmDevice) => Promise<DeviceCalibrationDoc>
    >();
    expectTypeOf<Proc['validateDevice']>().toEqualTypeOf<
      (doc: DeviceCalibrationDoc) => readonly Diagnostic[]
    >();
  });

  it('bảng RPC bốn phần (RuntimeApi & Rollout & RemotePolicy & Device) biên dịch; chữ ký bốn phương thức mới', () => {
    type M = MethodMapOf<
      RuntimeApi & RuntimeRolloutApi & RuntimeRemotePolicyApi & RuntimeDeviceApi
    >;
    type E = RuntimeEvents & RuntimeRolloutEvents;
    type Client = RpcClient<M, E>;
    type D = MethodMapOf<RuntimeDeviceApi>;
    expectTypeOf<keyof D>().toEqualTypeOf<
      'describeArm' | 'finishDeviceCalibration' | 'useDeviceCalibration' | 'getDeviceCalibration'
    >();
    expectTypeOf<M['describeArm']['params']>().toEqualTypeOf<'leader' | 'follower'>();
    expectTypeOf<M['describeArm']['result']>().toEqualTypeOf<ArmDescription | null>();
    expectTypeOf<M['finishDeviceCalibration']['result']>().toEqualTypeOf<DeviceCalibrationDoc>();
    expectTypeOf<M['useDeviceCalibration']['params']>().toEqualTypeOf<{
      readonly role: 'leader' | 'follower';
      readonly calibration: DeviceCalibrationDoc;
    }>();
    expectTypeOf<M['useDeviceCalibration']['result']>().toEqualTypeOf<void>();
    expectTypeOf<
      M['getDeviceCalibration']['result']
    >().toEqualTypeOf<DeviceCalibrationDoc | null>();
    // Phần cũ vẫn trong bảng ghép.
    expectTypeOf<M['finishCalibration']['result']>().toEqualTypeOf<LeRobotCalibration>();
    expectTypeOf<M['loadRemotePolicy']>().not.toBeNever();
    expectTypeOf<Parameters<Client['call']>[0]>().toExtend<keyof M>();
    // Bản cài chỉ có RuntimeApi vẫn phục vụ được bảng cũ.
    expectTypeOf<RpcHandlers<MethodMapOf<RuntimeApi>>>().not.toHaveProperty('describeArm');
  });

  it('DeviceCalibrationDoc qua structuredClone nguyên vẹn', () => {
    const doc: DeviceCalibrationDoc = {
      format: 'faibot-m1-calibration/1',
      robotType: 'faibot_m1',
      servos: {
        left_shoulder: { zero: 2051, sign: 1 },
        left_shoulder_b: { zero: 2040, sign: -1 },
        left_gripper: { closed: 1100, open: 2900 },
        lift: { zero: 0, countsPerM: 128000, offsetM: 0.25 },
      },
    };
    const copy = structuredClone(doc);
    expect(copy).toEqual(doc);
    expect(copy).not.toBe(doc);
    expect(JSON.parse(JSON.stringify(doc))).toEqual(doc);
    expectTypeOf<keyof DeviceCalibrationDoc>().toEqualTypeOf<'format' | 'robotType' | 'servos'>();
  });

  it('bốn mã HAL mới (C7) đã khai, không trùng, nằm trong miền hal', () => {
    const added = [
      'hal.pair_mismatch',
      'hal.out_of_soft_limits',
      'hal.config_mismatch',
      'hal.torque_enable_failed',
    ] as const;
    for (const c of added) expect(HAL_ERROR_CODES).toContain(c);
    expect(new Set(HAL_ERROR_CODES).size).toBe(HAL_ERROR_CODES.length);
    // Mã cũ vẫn đứng đầu, đúng thứ tự.
    expect(HAL_ERROR_CODES.slice(0, 7)).toEqual([
      'hal.motor_missing',
      'hal.wrong_model',
      'hal.calibration_invalid',
      'hal.calibration_mismatch',
      'hal.plugin_api_version',
      'hal.not_calibrated',
      'hal.torque_on',
    ]);
    expectTypeOf<(typeof added)[number]>().toExtend<ErrorCodeOf<'hal'>>();
  });

  // QC2 vòng 1 (3 Major, 1 Minor): ngữ nghĩa an toàn của trường mới nằm ở doc comment, kiểu không diễn đạt được.
  // Khoá câu chữ quy phạm để lane hal/runtime và người duyệt sau không gỡ nhầm.
  const doc = (file: string, member: string): string => {
    const src = readFileSync(new URL(file, import.meta.url), 'utf8');
    const at = src.search(new RegExp(`\\n\\s*(readonly )?${member}\\??[(:]`));
    expect(at, `${file}: ${member}`).toBeGreaterThan(0);
    const before = src.slice(0, at);
    const open = before.lastIndexOf('/**');
    expect(before.slice(open)).toMatch(/\*\/\s*$/);
    return before.slice(open).replace(/\s*\n\s*\*\s*/g, ' ');
  };

  it('commandBounds: thiếu khoá thì từ chối, bảng rỗng không gửi, thiết bị vẫn tự kẹp, nằm trong JointSpec.limits', () => {
    const d = doc('./hal.ts', 'commandBounds');
    expect(d).toContain('không có nhánh "không kẹp"');
    expect(d).toContain('thiếu khoá `<khớp>.pos`');
    expect(d).toContain('runtime từ chối lệnh của khớp đó');
    expect(d).toContain(
      'Bảng rỗng, hoặc gọi khi chưa có calibration đang dùng: runtime không gửi lệnh nào',
    );
    expect(d).toContain('thiết bị VẪN tự kẹp');
    expect(d).toContain('Biên phải nằm trong `JointSpec.limits`');
    expect(d).toContain('lấy giao của hai khoảng');
  });

  it('clearFault chỉ xoá chốt; setTorque(true) kiểm lại cặp và ném hal.pair_mismatch', () => {
    const d = doc('./hal.ts', 'clearFault');
    expect(d).toContain('KHÔNG xác nhận cặp đã hết lệch');
    expect(d).toContain('`setTorque(true)` PHẢI đọc lại mọi cặp');
    expect(d).toContain('ném `hal.pair_mismatch`, không bật servo nào');
    const e = readFileSync(new URL('./errors.ts', import.meta.url), 'utf8');
    expect(e.replace(/\s*\n\s*\*\s*/g, ' ')).toContain(
      '`setTorque(true)` kiểm lại cặp và ném lại mã này nếu cặp vẫn lệch',
    );
  });

  it('useDeviceCalibration: sai format/robotType là hal.calibration_invalid (HAL), runtime.invalid_argument (runtime), bản cũ giữ nguyên', () => {
    const h = doc('./hal.ts', 'useDeviceCalibration');
    expect(h).toContain('không dựa vào `validateDevice`');
    expect(h).toContain('`doc.format` khác `capabilities.calibrationFormat`');
    expect(h).toContain('`doc.robotType` khác `ArmPlugin.type`');
    expect(h).toContain('ném `hal.calibration_invalid`, không đọc servo');
    expect(h).toContain('Ném lỗi thì bản đang dùng giữ nguyên');
    const r = doc('./runtime.ts', 'useDeviceCalibration');
    expect(r).toContain('`calibration.format` khác `calibrationFormat`');
    expect(r).toContain("`runtime.invalid_argument` với `detail.field = 'calibration'`");
    expect(r).toContain('bản đang dùng giữ nguyên');
  });

  it('runtime chưa hỗ trợ trường mới phải từ chối nạp plugin khai trường đó', () => {
    const d = doc('./hal.ts', 'auxServos');
    for (const f of ['`auxServos`', '`JointSpec.locked`', '`ArmDevice.commandBounds`']) {
      expect(d).toContain(f);
    }
    expect(d).toContain('PHẢI từ chối nạp plugin khai trường đó');
    expect(d).toContain('không được bỏ qua im lặng');
  });
});
