// SPDX-License-Identifier: Apache-2.0
// ML.1 (phần contracts): hợp đồng bản gọn (C4 khớp vận tốc, `base`, `lift`; C5 nguồn lệnh UI; C7 mã mới).
// Chỉ thêm: phiên bản giữ nguyên, khoá cũ không đổi, trường mới đều tuỳ chọn.
import { readFileSync } from 'node:fs';
import { describe, expect, expectTypeOf, it } from 'vitest';
import type { ErrorCodeOf } from '../infra/errors.ts';
import {
  CONTRACTS_VERSION,
  type MethodMapOf,
  type RpcClient,
  type RpcHandlers,
} from '../infra/rpc.ts';
import { HAL_ERROR_CODES, RUNTIME_ERROR_CODES } from './errors.ts';
import {
  BASE_VELOCITY_KEYS,
  BASE_WATCHDOG_DEFAULT_MS,
  JOINT_KEY_SUFFIXES,
  PLUGIN_API_VERSION,
  VIRTUAL_MOTOR_ID,
  type ArmCapabilities,
  type BaseCapabilities,
  type JointCommand,
  type JointMap,
  type JointMapRule,
  type JointSpec,
  type LiftCapabilities,
} from './hal.ts';
import {
  DEFAULT_MOTION_KEYMAP,
  type ArmInfo,
  type JogBinding,
  type RuntimeSecondLeaderApi,
  type RuntimeSecondLeaderEvents,
  type SecondLeaderConnectRequest,
  type MotionAck,
  type MotionCommand,
  type MotionConfig,
  type MotionStatus,
  type RuntimeApi,
  type RuntimeDeviceApi,
  type RuntimeEvents,
  type RuntimeMotionApi,
  type RuntimeMotionEvents,
  type RuntimeRemotePolicyApi,
  type RuntimeRolloutApi,
} from './runtime.ts';

type RequiredKeys<T> = {
  [K in keyof T]-?: object extends Pick<T, K> ? never : K;
}[keyof T];

const BASE: BaseCapabilities = {
  wheelRadiusM: 0.05,
  baseRadiusM: 0.125,
  wheels: [
    { servo: 'base_left_wheel', angleDeg: 150 },
    { servo: 'base_back_wheel', angleDeg: 270 },
    { servo: 'base_right_wheel', angleDeg: 30 },
  ],
  maxWheelRaw: 3000,
  limits: [
    {
      upToHeightMm: 200,
      linearMps: 0.3,
      angularDps: 90,
      linearAccelMps2: 0.5,
      angularAccelDps2: 180,
    },
    {
      upToHeightMm: 600,
      linearMps: 0.15,
      angularDps: 45,
      linearAccelMps2: 0.25,
      angularAccelDps2: 90,
    },
  ],
  accelerationReg: 50,
};

const LIFT: LiftCapabilities = {
  minMm: 0,
  maxMm: 600,
  maxLeadMm: 50,
  stepMmPerTick: 5,
  homingTimeoutMs: 30_000,
};

describe('contracts/m1lite (ML.1)', () => {
  it('ML.1.version: CONTRACTS_VERSION 2, PLUGIN_API_VERSION 1', () => {
    expect(CONTRACTS_VERSION).toBe(2);
    expect(PLUGIN_API_VERSION).toBe(1);
  });

  it('ML.1.types.joint: command, key tuỳ chọn; hằng hậu tố và khoá đế', () => {
    expectTypeOf<JointSpec['command']>().toEqualTypeOf<JointCommand | undefined>();
    expectTypeOf<JointCommand>().toEqualTypeOf<'position' | 'velocity'>();
    expectTypeOf<JointSpec['key']>().toEqualTypeOf<string | undefined>();
    expect(JOINT_KEY_SUFFIXES).toEqual(['.pos', '.vel', '.height_mm']);
    expect(BASE_VELOCITY_KEYS).toEqual(['x.vel', 'y.vel', 'theta.vel']);
    expect(VIRTUAL_MOTOR_ID).toBe(-1);
    expect(BASE_WATCHDOG_DEFAULT_MS).toBe(250);
    const x: JointSpec = {
      name: 'x',
      motorId: VIRTUAL_MOTOR_ID,
      model: 'virtual',
      norm: 'degrees',
      command: 'velocity',
      key: 'x.vel',
    };
    const lift: JointSpec = {
      name: 'lift_axis',
      motorId: 11,
      model: 'sts3215',
      norm: 'degrees',
      key: 'lift_axis.height_mm',
    };
    expect(structuredClone([x, lift])).toEqual([x, lift]);
  });

  it('ML.1.types.base: mọi trường của base bắt buộc trừ watchdogMs; 3 bánh; bảng trần không rỗng', () => {
    expectTypeOf<RequiredKeys<BaseCapabilities>>().toEqualTypeOf<
      'wheelRadiusM' | 'baseRadiusM' | 'wheels' | 'maxWheelRaw' | 'limits' | 'accelerationReg'
    >();
    expectTypeOf<RequiredKeys<LiftCapabilities>>().toEqualTypeOf<
      'minMm' | 'maxMm' | 'maxLeadMm' | 'stepMmPerTick' | 'homingTimeoutMs'
    >();
    expectTypeOf<BaseCapabilities['wheels']['length']>().toEqualTypeOf<3>();
    // Đế "khai một nửa" không biên dịch: thiếu trần hay thiếu gia tốc phanh là lỗi kiểu.
    // @ts-expect-error thiếu limits, accelerationReg
    const half: BaseCapabilities = {
      wheelRadiusM: 0.05,
      baseRadiusM: 0.125,
      wheels: BASE.wheels,
      maxWheelRaw: 3000,
    };
    // @ts-expect-error bảng trần rỗng
    const empty: BaseCapabilities = { ...BASE, limits: [] };
    // @ts-expect-error hai bánh
    const two: BaseCapabilities = { ...BASE, wheels: [BASE.wheels[0], BASE.wheels[1]] };
    expect([half, empty, two]).toHaveLength(3);
    // Không có cờ "mở đế": vắng base là đế khoá, có base là đủ số.
    expectTypeOf<keyof BaseCapabilities>().not.toEqualTypeOf<'enabled'>();
    const caps: ArmCapabilities = {
      torqueControl: false,
      autoCalibrate: false,
      backdrivable: true,
      buses: ['left', 'right'],
      hotIoTimeoutMs: 12,
      base: BASE,
      lift: LIFT,
    };
    expect(structuredClone(caps)).toEqual(caps);
  });

  it('ML.1.types.motion: RuntimeMotionApi tách riêng, không trùng khoá cũ; bảng RPC năm phần biên dịch', () => {
    type Old =
      | keyof RuntimeApi
      | keyof RuntimeRolloutApi
      | keyof RuntimeRemotePolicyApi
      | keyof RuntimeDeviceApi;
    expectTypeOf<Extract<keyof RuntimeMotionApi, Old>>().toEqualTypeOf<never>();
    expectTypeOf<keyof RuntimeMotionApi>().toEqualTypeOf<
      'setMotionCommand' | 'setMotionConfig' | 'getMotionConfig' | 'getMotion' | 'homeLift'
    >();
    type M = MethodMapOf<
      RuntimeApi & RuntimeRolloutApi & RuntimeRemotePolicyApi & RuntimeDeviceApi & RuntimeMotionApi
    >;
    type E = RuntimeEvents & RuntimeMotionEvents;
    type Client = RpcClient<M, E>;
    expectTypeOf<M['setMotionCommand']['params']>().toEqualTypeOf<MotionCommand>();
    expectTypeOf<M['setMotionCommand']['result']>().toEqualTypeOf<MotionAck>();
    expectTypeOf<M['setMotionConfig']['params']>().toEqualTypeOf<MotionConfig>();
    expectTypeOf<M['getMotion']['result']>().toEqualTypeOf<MotionStatus>();
    expectTypeOf<E['runtime.motion']>().toEqualTypeOf<MotionStatus>();
    expectTypeOf<Parameters<Client['call']>[0]>().toExtend<keyof M>();
    expectTypeOf<RpcHandlers<MethodMapOf<RuntimeApi>>>().not.toHaveProperty('setMotionCommand');
    expectTypeOf<MotionCommand['source']>().toEqualTypeOf<'keyboard' | 'gamepad' | 'policy'>();
    expectTypeOf<RequiredKeys<MotionCommand>>().toEqualTypeOf<
      'source' | 'seq' | 't' | 'ttlMs' | 'deadman'
    >();
    expectTypeOf<NonNullable<MotionAck['code']>>().toExtend<ErrorCodeOf<'runtime'>>();
  });

  it('ML.1.types.jog: không có leader, tay lái bằng jog từ nguồn UI; bảng chỉ có motion', () => {
    expectTypeOf<MotionCommand['joints']>().toEqualTypeOf<
      Readonly<Record<string, number>> | undefined
    >();
    expectTypeOf<MotionConfig['jog']>().toEqualTypeOf<readonly JogBinding[] | undefined>();
    expectTypeOf<JogBinding['direction']>().toEqualTypeOf<1 | -1>();
    const map: JointMap = {
      leaderType: 'none',
      followerType: 'faibot_m1_lite',
      rules: [],
      motion: ['arm_left_elbow_flex', 'x', 'y', 'theta', 'lift_axis'],
    };
    const cmd: MotionCommand = {
      source: 'keyboard',
      seq: 1,
      t: 0,
      ttlMs: 200,
      deadman: true,
      joints: { 'arm_left_elbow_flex.pos': 20 },
    };
    expect(structuredClone({ map, cmd })).toEqual({ map, cmd });
  });

  it('ML.1.types.leaders: hai leader chỉ thêm, ArmRole giữ nguyên; leaderArm tuỳ chọn', () => {
    expectTypeOf<ArmInfo['role']>().toEqualTypeOf<'leader' | 'follower'>();
    expectTypeOf<JointMapRule['leaderArm']>().toEqualTypeOf<'primary' | 'second' | undefined>();
    type Old =
      | keyof RuntimeApi
      | keyof RuntimeRolloutApi
      | keyof RuntimeRemotePolicyApi
      | keyof RuntimeDeviceApi
      | keyof RuntimeMotionApi;
    expectTypeOf<Extract<keyof RuntimeSecondLeaderApi, Old>>().toEqualTypeOf<never>();
    type M = MethodMapOf<RuntimeApi & RuntimeMotionApi & RuntimeSecondLeaderApi>;
    expectTypeOf<M['connectSecondLeader']['params']>().toEqualTypeOf<SecondLeaderConnectRequest>();
    expectTypeOf<M['connectSecondLeader']['result']>().toEqualTypeOf<ArmInfo>();
    expectTypeOf<
      keyof (RuntimeEvents & RuntimeMotionEvents & RuntimeSecondLeaderEvents)
    >().toExtend<string>();
    const two: JointMap = {
      leaderType: 'so101_leader',
      followerType: 'faibot_m1_lite',
      rules: [
        { leader: 'elbow_flex', follower: 'arm_left_elbow_flex', scale: 1, offset: 0 },
        {
          leader: 'elbow_flex',
          follower: 'arm_right_elbow_flex',
          scale: 1,
          offset: 0,
          leaderArm: 'second',
        },
      ],
    };
    expect(two.rules[1]?.leaderArm).toBe('second');
  });

  it('ML.1.types.map: JointMap.motion tuỳ chọn, bảng cũ vẫn hợp lệ', () => {
    expectTypeOf<JointMap['motion']>().toEqualTypeOf<readonly string[] | undefined>();
    const old: JointMap = { leaderType: 'so101_leader', followerType: 'so101_follower', rules: [] };
    expect(old.motion).toBeUndefined();
  });

  it('ML.1.keymap: bảng phím mặc định theo LeKiwi, không phím trùng, không có q, không có phím yaw', () => {
    const keys = Object.values(DEFAULT_MOTION_KEYMAP);
    expect(new Set(keys).size).toBe(keys.length);
    expect(DEFAULT_MOTION_KEYMAP).toMatchObject({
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
    });
    expect(keys).not.toContain('q');
    expect(keys).not.toContain('n');
    expect(keys).not.toContain('m');
  });

  it('ML.1.errors: sáu mã mới (C7) đã khai, đúng miền, không trùng; mã cũ giữ thứ tự', () => {
    const hal = [
      'hal.base_watchdog',
      'hal.lift_not_homed',
      'hal.lift_limit',
      'hal.lift_homing_timeout',
    ] as const;
    const rt = [
      'runtime.motion_source_stale',
      'runtime.motion_source_conflict',
      'runtime.motion_locked',
    ] as const;
    for (const c of hal) expect(HAL_ERROR_CODES).toContain(c);
    for (const c of rt) expect(RUNTIME_ERROR_CODES).toContain(c);
    expect(new Set(HAL_ERROR_CODES).size).toBe(HAL_ERROR_CODES.length);
    expect(new Set(RUNTIME_ERROR_CODES).size).toBe(RUNTIME_ERROR_CODES.length);
    expect(HAL_ERROR_CODES.slice(-4)).toEqual(hal);
    expect(RUNTIME_ERROR_CODES.slice(-3)).toEqual(rt);
    expect(HAL_ERROR_CODES.indexOf('hal.torque_enable_failed')).toBe(HAL_ERROR_CODES.length - 5);
  });

  // Ngữ nghĩa an toàn không diễn đạt được bằng kiểu: khoá câu chữ quy phạm.
  const flat = (file: string): string =>
    readFileSync(new URL(file, import.meta.url), 'utf8').replace(/\s*\n\s*(\*|\/\/)\s*/g, ' ');

  it('ML.1.doc: đế/lift vắng là khoá; policy bị ép; runtime chưa hỗ trợ trường mới phải từ chối', () => {
    const h = flat('./hal.ts');
    expect(h).toContain('Plugin không khai `base` thì đế khoá');
    expect(h).toContain('Plugin không khai `lift` thì lift khoá');
    expect(h).toContain('`ArmCapabilities.base`, `ArmCapabilities.lift`');
    expect(h).toContain('Biên lệnh theo khoá đầy đủ của khớp');
    const r = flat('./runtime.ts');
    expect(r).toContain('`policy`: runtime luôn ép đế 0 và lift giữ, bất kể giá trị');
    expect(r).toContain('đế, lift và khớp jog không chạy lại cho tới khi mọi nguồn đã nhả');
    expect(r).toContain("đế khoá (`baseLocked = 'lift_not_homed'`)");
    expect(r).toContain(
      'đi qua kẹp giới hạn mềm, bước tối đa mỗi tick và watchdog như lệnh từ leader',
    );
    expect(h).toContain('bỏ qua `leaderArm` thì leader thứ nhất lái nhầm cả hai tay');
  });
});

describe('m1lite: sửa theo QC2 vòng 2', () => {
  it('MotionStatus có lý do khoá đế khi lift chưa về gốc, xung đột, watchdog', () => {
    const reasons: MotionStatus['baseLocked'][] = ['lift_not_homed', 'conflict', 'watchdog'];
    expect(reasons).toHaveLength(3);
  });
});
