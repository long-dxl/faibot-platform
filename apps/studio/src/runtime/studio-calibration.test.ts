// SPDX-License-Identifier: Apache-2.0
// PLAN 3.6 điểm 2 (UI mục 5) qua kho Platform: lúc kết nối luôn so file trên máy với servo (chỉ đọc), trùng thì
// `useCalibration`, lệch hay chỉ có bản trên servo thì hỏi; `useCalibration` lệch thì báo lỗi, không đánh dấu đã calibrate.
import type { ArmRole } from '@faibotic/contracts';
import { describe, expect, it } from 'vitest';
import { DeviceCalibrationStore } from '../calibration/device-store.ts';
import { CalibrationStore, type KeyValue } from '../calibration/store.ts';
import { ROLE_ID } from '../i18n/ui.vi.ts';
import type { ControlClient } from './control-client.ts';
import { handlersOf } from './control-host.ts';
import { FakeRuntime } from './fake-runtime.ts';
import { MOTORS } from './motors.ts';
import { RpcError } from './rpc-error.ts';
import { Studio } from './studio.ts';

function memory(): KeyValue {
  const m = new Map<string, string>();
  return {
    getItem: (k) => m.get(k) ?? null,
    setItem: (k, v) => void m.set(k, v),
    removeItem: (k) => void m.delete(k),
  };
}

function harness(o: { useMismatch?: boolean } = {}) {
  const rt = new FakeRuntime(() => undefined, {
    now: () => 0,
    every: () => () => undefined,
  });
  const h = handlersOf(rt) as Record<string, (p: unknown) => Promise<unknown>>;
  const calls: string[] = [];
  const client = {
    ready: Promise.resolve({ contractsVersion: 2 }),
    on: () => () => undefined,
    call: async (method: string, params: unknown) => {
      calls.push(method);
      if (method === 'useCalibration' && o.useMismatch) {
        throw new RpcError('hal.calibration_mismatch', 'servo đổi sau lần đọc');
      }
      try {
        return await h[method]!(params);
      } catch (e) {
        throw e instanceof RpcError ? e : new RpcError('runtime.handler_failed', String(e));
      }
    },
  } as unknown as ControlClient;
  const store = new CalibrationStore(MOTORS, memory());
  const s = new Studio(
    () => ({ client, dispose: () => undefined }),
    store,
    undefined,
    undefined,
    new DeviceCalibrationStore(memory()),
  );
  s.start();
  return { s, rt, store, calls };
}

const role: ArmRole = 'follower';

describe('Platform: calibration lúc kết nối', () => {
  it('file trùng servo: useCalibration, không hỏi, không ghi gì', async () => {
    const { s, rt, store, calls } = harness();
    await s.connect(role, 'fake');
    await rt.simPresetCalibration(role);
    store.set(role, ROLE_ID[role], await rt.readCalibration(role));
    await s.disconnect(role);
    calls.length = 0;
    await s.connect(role, 'fake');
    expect(calls).toEqual([
      'connect',
      'describeArm',
      'readCalibration',
      'useCalibration',
      'getArm',
    ]);
    expect(s.getSnapshot().arms[role]?.calibrated).toBe(true);
    expect(s.getSnapshot().calPrompt[role]).toBeUndefined();
  });

  it('file lệch servo: hỏi, không dùng bản nào', async () => {
    const { s, rt, store, calls } = harness();
    await s.connect(role, 'fake');
    await rt.simPresetCalibration(role);
    const servo = await rt.readCalibration(role);
    store.set(role, ROLE_ID[role], {
      ...servo,
      gripper: { ...servo['gripper']!, range_max: servo['gripper']!.range_max - 1 },
    });
    await s.disconnect(role);
    calls.length = 0;
    await s.connect(role, 'fake');
    expect(calls).toEqual(['connect', 'describeArm', 'readCalibration']);
    expect(s.getSnapshot().calPrompt[role]?.kind).toBe('mismatch');
    expect(s.getSnapshot().arms[role]?.calibrated).toBe(false);
  });

  it('không file, servo đã calibrate: hỏi; đồng ý thì dùng và lưu file trùng servo', async () => {
    const { s, rt, store } = harness();
    await s.connect(role, 'fake');
    await rt.simPresetCalibration(role);
    await s.disconnect(role);
    await s.connect(role, 'fake');
    expect(s.getSnapshot().calPrompt[role]?.kind).toBe('servo_only');
    expect(await s.acceptServoCalibration(role)).toBe(true);
    expect(store.get(role, ROLE_ID[role])).toEqual(await rt.readCalibration(role));
    expect(s.getSnapshot().arms[role]?.calibrated).toBe(true);
  });

  it('useCalibration qua RPC bị từ chối (servo đổi sau lần đọc): banner lỗi', async () => {
    const { s, rt, store } = harness({ useMismatch: true });
    await s.connect(role, 'fake');
    await rt.simPresetCalibration(role);
    store.set(role, ROLE_ID[role], await rt.readCalibration(role));
    await s.disconnect(role);
    await s.connect(role, 'fake');
    expect(s.getSnapshot().error?.code).toBe('hal.calibration_mismatch');
    expect(s.getSnapshot().calPrompt[role]).toBeUndefined();
  });

  it('ArmInfo.calibrated lấy từ runtime: bắt đầu calibrate thì tắt, huỷ thì dùng lại bản trước', async () => {
    const { s, rt } = harness();
    await s.connect(role, 'fake');
    await rt.simPresetCalibration(role);
    await s.refreshArm(role);
    expect(s.getSnapshot().arms[role]?.calibrated).toBe(true);
    await s.call('runCalibrationStep', { role, stepId: 'prepare' });
    await s.refreshArm(role);
    expect(s.getSnapshot().arms[role]?.calibrated).toBe(false);
    await s.call('cancelCalibration', role);
    await s.refreshArm(role);
    expect(s.getSnapshot().arms[role]?.calibrated).toBe(true);
    expect(s.getSnapshot().arms[role]?.source).toBe('fake');
  });

  it('huỷ calibrate khi chưa có calibration đang dùng: vẫn chưa calibrate dù servo có bản cũ', async () => {
    const { s, rt } = harness();
    await s.connect(role, 'fake');
    await rt.simPresetCalibration(role);
    await s.disconnect(role);
    await s.connect(role, 'fake');
    s.dismissCalibrationPrompt(role);
    await s.call('runCalibrationStep', { role, stepId: 'prepare' });
    await s.call('cancelCalibration', role);
    await s.refreshArm(role);
    expect(s.getSnapshot().arms[role]?.calibrated).toBe(false);
  });
});

describe('Platform: Faibot M1 (calibration định dạng riêng)', () => {
  it('kết nối M1: đọc mô tả, không đọc file LeRobot; file trong kho riêng được dùng ở lần nối sau', async () => {
    const { s, rt, store, calls } = harness();
    await Promise.resolve();
    await new Promise((r) => setTimeout(r, 0));
    calls.length = 0;
    await s.connect(role, 'fake', undefined, 'faibot_m1');
    expect(calls).toEqual(['connect', 'describeArm']);
    expect(s.getSnapshot().devices[role]?.type).toBe('faibot_m1');
    expect(s.getSnapshot().arms[role]?.calibrated).toBe(false);
    await rt.simPresetCalibration(role);
    const doc = (await rt.getDeviceCalibration(role))!;
    s.saveDeviceCalibration(role, doc);
    expect(store.get(role, ROLE_ID[role])).toBeNull();
    expect(s.deviceCalibrationFile(role)).toEqual(doc);
    await s.disconnect(role);
    expect(s.getSnapshot().devices[role]).toBeUndefined();
    calls.length = 0;
    await s.connect(role, 'fake', undefined, 'faibot_m1');
    expect(calls).toEqual(['connect', 'describeArm', 'useDeviceCalibration', 'getArm']);
    expect(s.getSnapshot().arms[role]?.calibrated).toBe(true);
  });

  it('file M1 v0.4 cũ (servo B, thiếu yaw cổ tay): kho bỏ qua, không gửi xuống runtime, báo file cũ, tay chưa calibrate', async () => {
    const { s, rt } = harness();
    await s.connect(role, 'fake', undefined, 'faibot_m1');
    await rt.simPresetCalibration(role);
    const doc = (await rt.getDeviceCalibration(role))!;
    const servos: Record<string, Readonly<Record<string, number>>> = {
      ...doc.servos,
      left_shoulder_b: { zero: 2048, sign: -1 },
    };
    delete servos['left_wrist_yaw'];
    s.saveDeviceCalibration(role, { ...doc, servos });
    await s.disconnect(role);
    expect(s.deviceCalibrationFile(role)).toBeNull();
    await s.connect(role, 'fake', undefined, 'faibot_m1');
    expect(s.deviceCalibrationFile(role)).toBeNull();
    expect(s.getSnapshot().arms[role]?.calibrated).toBe(false);
    // không im lặng: báo file cũ, calibrate lại
    expect(s.getSnapshot().error).toMatchObject({
      code: 'hal.calibration_mismatch',
      message: 'file calibration cũ, calibrate lại',
      detail: { reason: 'stale_file' },
    });
  });
});
