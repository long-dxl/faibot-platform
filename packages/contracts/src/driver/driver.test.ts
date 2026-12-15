// SPDX-License-Identifier: Apache-2.0
// T0.5 (phần driver): lớp giả cài đủ interface thì biên dịch được; thiếu phương thức thì tsc báo lỗi.
// Bảng thanh ghi đối chiếu với fixture sinh từ LeRobot 0.6.1 (tools/compat/bus/gen_fixtures.py).
import { describe, expect, expectTypeOf, it } from 'vitest';
import tablesFixture from '../../../../tools/compat/bus/fixtures/sts3215-tables.json';
import type { LeRobotCalibration } from '../data/calibration.ts';
import type { MethodMapOf, RpcClient } from '../infra/rpc.ts';
import { BUS_ERROR_CODES, HAL_ERROR_CODES, RUNTIME_ERROR_CODES } from './errors.ts';
import {
  FEETECH_ERROR_BIT,
  FEETECH_INSTRUCTION,
  STS3215,
  STS3215_CONTROL_TABLE,
  type BusStats,
  type EmergencyBusReport,
  type FeetechBus,
  type Reg,
} from './feetech.ts';
import {
  PLUGIN_API_VERSION,
  type ArmDevice,
  type ArmPlugin,
  type CalibrationProcedure,
  type CalibrationStepHooks,
  type Diagnostic,
  type EmergencyTorqueReport,
  type RangeSample,
} from './hal.ts';
import {
  RECORD_HELD,
  RECORD_LINK_VERSION,
  type RecordLinkFromRecorder,
  type RecordLinkPort,
  type RecordLinkToRecorder,
} from './record-link.ts';
import type {
  ArmInfo,
  RecordDatasetRequest,
  RecordStatus,
  RuntimeApi,
  RuntimeEvents,
  ServoWarning,
  SessionState,
} from './runtime.ts';
import type { DatasetHandle, DatasetRecovery, EpisodeResult } from '../data/dataset.ts';
import type { SerialPeer, SerialTransport } from './transport.ts';

class FakeTransport implements SerialTransport {
  readonly kind = 'fake' as const;
  open(): Promise<void> {
    return Promise.resolve();
  }
  write(): Promise<void> {
    return Promise.resolve();
  }
  read(): Promise<Uint8Array> {
    return Promise.resolve(new Uint8Array(0));
  }
  discardInput(): Promise<void> {
    return Promise.resolve();
  }
  close(): Promise<void> {
    return Promise.resolve();
  }
}

// @ts-expect-error thiếu discardInput() và kind
class MissingDiscard implements SerialTransport {
  open(): Promise<void> {
    return Promise.resolve();
  }
  write(): Promise<void> {
    return Promise.resolve();
  }
  read(): Promise<Uint8Array> {
    return Promise.resolve(new Uint8Array(0));
  }
  close(): Promise<void> {
    return Promise.resolve();
  }
}

class FakePeer implements SerialPeer {
  hostWrite(): void {}
  hostRead(): Uint8Array {
    return new Uint8Array(0);
  }
  hostDiscard(): void {}
  waitReadable(): Promise<void> {
    return Promise.resolve();
  }
  now(): number {
    return 0;
  }
}

// @ts-expect-error thiếu waitReadable()
class MissingWait implements SerialPeer {
  hostWrite(): void {}
  hostRead(): Uint8Array {
    return new Uint8Array(0);
  }
  hostDiscard(): void {}
  now(): number {
    return 0;
  }
}

class FakeBus implements FeetechBus {
  ping(): Promise<{ model: number } | null> {
    return Promise.resolve({ model: STS3215.modelNumber });
  }
  read(_reg: Reg): Promise<number> {
    return Promise.resolve(0);
  }
  write(): Promise<void> {
    return Promise.resolve();
  }
  syncRead(): Promise<Map<number, number>> {
    return Promise.resolve(new Map<number, number>());
  }
  syncWrite(): Promise<void> {
    return Promise.resolve();
  }
  stats(): BusStats {
    return { txPackets: 0, rxErrors: 0, retries: 0, lastRoundTripMs: 0 };
  }
  emergencyTorqueOff(): Promise<EmergencyBusReport> {
    return Promise.resolve({ sent: true, stillOn: [], silent: [] });
  }
  resume(): void {}
}

// @ts-expect-error thiếu syncWrite() và stats()
class MissingSync implements FeetechBus {
  ping(): Promise<null> {
    return Promise.resolve(null);
  }
  read(): Promise<number> {
    return Promise.resolve(0);
  }
  write(): Promise<void> {
    return Promise.resolve();
  }
  syncRead(): Promise<Map<number, number>> {
    return Promise.resolve(new Map<number, number>());
  }
}

const device: ArmDevice = {
  readState: () => Promise.resolve({ 'gripper.pos': 0 }),
  sendAction: () => Promise.resolve(),
  setTorque: () => Promise.resolve(),
  readTorque: () => Promise.resolve(false),
  emergencyTorqueOff: () => Promise.resolve({ sent: true, confirmed: true, unconfirmed: [] }),
  resume: () => undefined,
  configure: () => Promise.resolve(),
  applyCalibration: () => Promise.resolve(),
  readCalibration: () => Promise.resolve({}),
  useCalibration: () => Promise.resolve(),
  diagnose: () => Promise.resolve([]),
  lastStatus: () => ({ gripper: 0 }),
  readTemperatures: () => Promise.resolve({ gripper: 30 }),
  disconnect: () => Promise.resolve(),
};

const procedure: CalibrationProcedure = {
  steps: [{ id: 'middle', messageKey: 'cal.middle', kind: 'wait_user' }],
  runStep: () => Promise.resolve(),
  stopRecording: () => Promise.resolve(),
  cancel: () => Promise.resolve(),
  finish: () =>
    Promise.resolve({
      gripper: { id: 6, drive_mode: 0, homing_offset: -1234, range_min: 2000, range_max: 3300 },
    }),
  validate: () => [],
};

const plugin: ArmPlugin = {
  pluginApiVersion: PLUGIN_API_VERSION,
  type: 'so101_follower',
  joints: [{ name: 'gripper', motorId: 6, model: 'sts3215', norm: 'range_0_100' }],
  capabilities: {
    torqueControl: true,
    autoCalibrate: false,
    backdrivable: true,
    buses: ['main'],
    hotIoTimeoutMs: 12,
  },
  connect: () => Promise.resolve(device),
  calibration: procedure,
};

describe('contracts/driver', () => {
  it('transport.fakes: lớp giả cài đủ SerialTransport và SerialPeer', async () => {
    const t = new FakeTransport();
    expect(t.kind).toBe('fake');
    expect(await t.read()).toHaveLength(0);
    expect(new FakePeer().now()).toBe(0);
    expect([MissingDiscard, MissingWait, MissingSync]).toHaveLength(3);
  });

  it('feetech.reg: Reg là union đóng, không nhận string tự do', async () => {
    const r: Reg = 'Homing_Offset';
    // @ts-expect-error tên thanh ghi không có trong tables.py
    const bad: Reg = 'Goal_Pos';
    expectTypeOf<'Present_Position'>().toExtend<Reg>();
    expect(await new FakeBus().read(r)).toBe(0);
    expect(bad).toBe('Goal_Pos');
  });

  it('feetech.table: bảng thanh ghi khớp tables.py của LeRobot 0.6.1 (đủ dòng, đúng thứ tự)', () => {
    expect(tablesFixture.lerobot).toBe('0.6.1');
    const ours = Object.entries(STS3215_CONTROL_TABLE).map(([name, s]) => ({
      name,
      address: s.address,
      size: s.size,
    }));
    expect(ours).toEqual(tablesFixture.control_table);
    const readOnly = Object.entries(STS3215_CONTROL_TABLE)
      .filter(([, s]) => s.readOnly)
      .map(([n]) => n);
    expect(readOnly).toEqual(tablesFixture.read_only);
    const signed = Object.fromEntries(
      Object.entries(STS3215_CONTROL_TABLE).flatMap(([n, s]) =>
        'signBit' in s ? [[n, s.signBit]] : [],
      ),
    );
    // bảng mã hoá của LeRobot còn có Goal_Speed, Present_Speed: không có trong bảng thanh ghi STS
    const expected = Object.fromEntries(
      Object.entries(tablesFixture.encodings).filter(([n]) => n in STS3215_CONTROL_TABLE),
    );
    expect(signed).toEqual(expected);
    expect(STS3215.modelNumber).toBe(tablesFixture.model_number);
    expect(STS3215.resolution).toBe(tablesFixture.resolution);
    expect(STS3215.broadcastId).toBe(tablesFixture.broadcast_id);
    expect(STS3215.maxId).toBe(tablesFixture.max_id);
    expect(FEETECH_INSTRUCTION).toEqual(tablesFixture.instructions);
    expect(FEETECH_ERROR_BIT).toEqual(tablesFixture.error_bits);
  });

  it('hal.plugin: plugin và thiết bị giả dùng được; thiếu phương thức là lỗi kiểu', async () => {
    // @ts-expect-error thiếu diagnose() và disconnect()
    const partial: ArmDevice = {
      readState: () => Promise.resolve({}),
      sendAction: () => Promise.resolve(),
      setTorque: () => Promise.resolve(),
      applyCalibration: () => Promise.resolve(),
    };
    const dev = await plugin.connect({ transports: { main: new FakeTransport() } });
    expect(await dev.readState()).toEqual({ 'gripper.pos': 0 });
    const cal = await plugin.calibration.finish(dev);
    expect(cal.gripper?.homing_offset).toBe(-1234);
    const d: Diagnostic = { motor: 'gripper', level: 'error', code: 'bus.timeout' };
    // @ts-expect-error mã lỗi phải thuộc miền bus hoặc hal
    const wrong: Diagnostic = { motor: null, level: 'warn', code: 'hub.auth' };
    expect([partial, d, wrong]).toHaveLength(3);
  });

  it('runtime.api: bảng RPC sinh từ RuntimeApi; RpcClient<MethodMapOf<RuntimeApi>, RuntimeEvents> biên dịch', () => {
    type M = MethodMapOf<RuntimeApi>;
    type Client = RpcClient<M, RuntimeEvents>;
    expectTypeOf<Parameters<Client['on']>[0]>().toEqualTypeOf<
      | 'runtime.state'
      | 'runtime.tick'
      | 'runtime.joints'
      | 'runtime.error'
      | 'runtime.calibration.range'
      | 'runtime.record'
      | 'runtime.servo'
    >();
    expectTypeOf<RuntimeEvents['runtime.record']>().toEqualTypeOf<RecordStatus>();
    expectTypeOf<RuntimeEvents['runtime.servo']>().toEqualTypeOf<ServoWarning>();
    expectTypeOf<M['startRecord']['params']>().toEqualTypeOf<{ readonly task: string }>();
    expectTypeOf<M['startRecord']['result']>().toEqualTypeOf<{ readonly episodeIndex: number }>();
    expectTypeOf<M['stopRecord']['result']>().toEqualTypeOf<EpisodeResult>();
    expectTypeOf<M['discardEpisode']['params']>().toEqualTypeOf<undefined>();
    expectTypeOf<M['finalizeDataset']['result']>().toEqualTypeOf<DatasetHandle>();
    expectTypeOf<M['getRecord']['result']>().toEqualTypeOf<RecordStatus>();
    expectTypeOf<M['openDataset']['result']>().toEqualTypeOf<RecordStatus>();
    expectTypeOf<ArmDevice['lastStatus']>().toEqualTypeOf<() => Readonly<Record<string, number>>>();
    expectTypeOf<ArmDevice['readTemperatures']>().toEqualTypeOf<
      () => Promise<Record<string, number>>
    >();
    expectTypeOf<M['estop']['params']>().toEqualTypeOf<undefined>();
    expectTypeOf<M['getState']['result']>().toEqualTypeOf<SessionState>();
    expectTypeOf<M['stopCalibrationRange']['params']>().toEqualTypeOf<'leader' | 'follower'>();
    expectTypeOf<M['readCalibration']['result']>().toEqualTypeOf<LeRobotCalibration>();
    expectTypeOf<null>().not.toExtend<M['readCalibration']['result']>();
    expectTypeOf<M['useCalibration']['params']>().toEqualTypeOf<{
      readonly role: 'leader' | 'follower';
      readonly calibration: LeRobotCalibration;
    }>();
    expectTypeOf<M['useCalibration']['result']>().toEqualTypeOf<void>();
    expectTypeOf<M['getArm']['result']>().toEqualTypeOf<ArmInfo | null>();
    expectTypeOf<M['cancelCalibration']['params']>().toEqualTypeOf<'leader' | 'follower'>();
    expectTypeOf<M['cancelCalibration']['result']>().toEqualTypeOf<void>();
    expectTypeOf<'calibrate'>().toExtend<SessionState>();
    expectTypeOf<SessionState>().toEqualTypeOf<
      'idle' | 'calibrate' | 'teleop' | 'record' | 'rollout' | 'estopping' | 'estopped' | 'fault'
    >();
    expectTypeOf<
      RuntimeEvents['runtime.calibration.range']['motors'][string]['max']
    >().toEqualTypeOf<number>();
    // sự kiện biên độ của C5 dùng lại đúng kiểu RangeSample của C4
    expectTypeOf<
      RuntimeEvents['runtime.calibration.range']['motors'][string]
    >().toEqualTypeOf<RangeSample>();
    expectTypeOf<ArmDevice['readTorque']>().toEqualTypeOf<() => Promise<boolean>>();
    expectTypeOf<ArmDevice['emergencyTorqueOff']>().toEqualTypeOf<
      () => Promise<EmergencyTorqueReport>
    >();
    expectTypeOf<ArmDevice['configure']>().toEqualTypeOf<() => Promise<void>>();
    expectTypeOf<ArmDevice['useCalibration']>().toEqualTypeOf<
      (c: LeRobotCalibration) => Promise<void>
    >();
    expectTypeOf<Parameters<CalibrationProcedure['runStep']>[2]>().toEqualTypeOf<
      CalibrationStepHooks | undefined
    >();
    expectTypeOf<
      NonNullable<Parameters<CalibrationProcedure['runStep']>[2]>['onRange']
    >().toEqualTypeOf<((motors: Readonly<Record<string, RangeSample>>) => void) | undefined>();
    expectTypeOf<M['setTorque']['params']>().toEqualTypeOf<{
      readonly role: 'leader' | 'follower';
      readonly on: boolean;
    }>();
  });

  it('record-link: thông điệp hai chiều phân biệt theo type; sample mang Float32Array', () => {
    expect(RECORD_LINK_VERSION).toBe(1);
    expect(RECORD_HELD).toEqual({ STATE: 1, ACTION: 2 });
    const sent: RecordLinkToRecorder[] = [];
    const port: RecordLinkPort<RecordLinkToRecorder, RecordLinkFromRecorder> = {
      postMessage: (m) => void sent.push(m),
      onmessage: null,
    };
    port.postMessage({ type: 'tick', tick: 3, t: 1 });
    port.postMessage({
      type: 'sample',
      tick: 3,
      t: 1,
      state: new Float32Array(6),
      action: new Float32Array(6),
      held: RECORD_HELD.STATE,
    });
    // @ts-expect-error lệnh có seq phải mang seq
    const bad: RecordLinkToRecorder = { type: 'episode.end' };
    expectTypeOf<
      Extract<RecordLinkFromRecorder, { ok: false }>['error']['code']
    >().toExtend<string>();
    expect(sent.map((m) => m.type)).toEqual(['tick', 'sample']);
    expect(bad.type).toBe('episode.end');
  });

  it('record.recovery: RecordStatus.recovery? chỉ thêm (C9 v0.2); RecordStatus không có recovery vẫn hợp lệ', () => {
    expectTypeOf<RecordStatus['recovery']>().toEqualTypeOf<DatasetRecovery | undefined>();
    expectTypeOf<Omit<RecordStatus, 'recovery'>>().toExtend<RecordStatus>();
    expectTypeOf<RecordDatasetRequest['resume']>().toEqualTypeOf<boolean | undefined>();
    const base = {
      phase: 'ready',
      t: 0,
      repoId: 'lab/a',
      episodeIndex: null,
      frames: 0,
      episodes: 2,
      totalFrames: 60,
      heldFrames: 0,
      reusedImages: 0,
      encodeQueue: 0,
      imageLagP95Ms: null,
      storage: null,
    } as const satisfies RecordStatus;
    const withRecovery: RecordStatus = {
      ...base,
      recovery: { state: 'recovered', episodes: 2, frames: 60, lostEpisode: 2, removed: ['x.tmp'] },
    };
    expect(structuredClone(withRecovery)).toStrictEqual(withRecovery);
  });

  it('errors.codes: mã lỗi driver đúng miền, đủ danh sách lỗi giả', () => {
    expect(BUS_ERROR_CODES.every((c) => c.startsWith('bus.'))).toBe(true);
    expect(HAL_ERROR_CODES.every((c) => c.startsWith('hal.'))).toBe(true);
    expect(RUNTIME_ERROR_CODES.every((c) => c.startsWith('runtime.'))).toBe(true);
    for (const c of [
      'timeout',
      'checksum',
      'id_mismatch',
      'id_duplicate',
      'garbage',
      'register_read_only',
      'servo_status',
    ]) {
      expect(BUS_ERROR_CODES).toContain(`bus.${c}`);
    }
    for (const c of ['invalid_state', 'invalid_argument', 'invalid_joint_map', 'internal']) {
      expect(RUNTIME_ERROR_CODES).toContain(`runtime.${c}`);
    }
    expect(HAL_ERROR_CODES).toContain('hal.not_calibrated');
    expect(RUNTIME_ERROR_CODES).toContain('runtime.recorder_unavailable');
    expect(new Set(RUNTIME_ERROR_CODES).size).toBe(RUNTIME_ERROR_CODES.length);
  });
});
