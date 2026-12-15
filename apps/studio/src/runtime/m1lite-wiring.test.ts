// SPDX-License-Identifier: Apache-2.0
// ML.10 (unit, nối runtime thật): bus gửi khi nối bản gọn, cờ cấu hình test qua tên worker, góc twin theo độ cho bản
// gọn, lỗi giả riêng qua control-host, ô chọn robot có bản gọn ở bản build thường, câu calibrate riêng.
import { describe, expect, it } from 'vitest';
import { DeviceCalibrationStore } from '../calibration/device-store.ts';
import type { ArmDescription } from '@faibotic/contracts';
import { CalibrationStore, decideOnConnect, type KeyValue } from '../calibration/store.ts';
import { m1LiteDescription } from './fake-m1lite.ts';
import type { ControlClient } from './control-client.ts';
import { MOTORS } from './motors.ts';
import { RpcError } from './rpc-error.ts';
import { Studio } from './studio.ts';
import { STEP_TEXTS } from '../i18n/ui.vi.ts';
import { handlersOf, m1LiteFaultOf } from './control-host.ts';
import { FakeRuntime } from './fake-runtime.ts';
import { M1_LITE_TRAM_BAN_TYPE, M1_LITE_TYPE, liteMissingCameras, twinJoints } from './m1lite.ts';
import { controlWorkerName, m1LiteTestConfigOf } from './m1lite-sim.ts';
import { FOLLOWER_TYPES, connectBuses, loadFollowerType, portsNeeded } from './robots.ts';

describe('ml10.wiring', () => {
  it('ml10.wiring.buses: bản gọn hai bus left/right theo thứ tự cổng; tay khác một bus main', () => {
    expect(connectBuses(M1_LITE_TYPE, 'fake')).toEqual({
      left: { kind: 'fake' },
      right: { kind: 'fake' },
    });
    expect(connectBuses(M1_LITE_TYPE, 'webserial', [2, 0])).toEqual({
      left: { kind: 'webserial', portIndex: 2 },
      right: { kind: 'webserial', portIndex: 0 },
    });
    expect(connectBuses('so101_follower', 'webserial', [1])).toEqual({
      main: { kind: 'webserial', portIndex: 1 },
    });
    expect(connectBuses('faibot_m1', 'fake')).toEqual({
      left: { kind: 'fake' },
      right: { kind: 'fake' },
      base: { kind: 'fake' },
    });
    expect(portsNeeded('faibot_m1')).toBe(3);
    expect(portsNeeded(M1_LITE_TYPE)).toBe(2);
    expect(portsNeeded('so101_follower')).toBe(1);
  });

  it('ml10.wiring.picker: bản gọn chọn được ở bản build thường và lựa chọn được giữ', () => {
    expect(FOLLOWER_TYPES).toContain(M1_LITE_TYPE);
    const m = new Map<string, string>([['faibotic.robot/follower', M1_LITE_TYPE]]);
    expect(loadFollowerType({ getItem: (k) => m.get(k) ?? null, setItem: () => undefined })).toBe(
      M1_LITE_TYPE,
    );
  });

  it('ml10.wiring.testconfig: chỉ đúng "1" mới bật cấu hình test; mặc định tắt', () => {
    expect(m1LiteTestConfigOf(controlWorkerName('1'))).toBe(true);
    for (const v of [null, '', '0', 'true', '1 ']) {
      expect(controlWorkerName(v)).toBe('control');
      expect(m1LiteTestConfigOf(controlWorkerName(v))).toBe(false);
    }
    expect(m1LiteTestConfigOf(undefined)).toBe(false);
  });

  it('ml10.wiring.twin: bản gọn gửi độ nguyên; SO-101 và Faibot M1 gửi radian', () => {
    expect(twinJoints(M1_LITE_TYPE, { arm_left_elbow_flex: 45 })).toEqual({
      arm_left_elbow_flex: 45,
    });
    expect(twinJoints('so101_leader', { elbow_flex: 180 }).elbow_flex).toBeCloseTo(Math.PI, 12);
    expect(twinJoints('faibot_m1', { left_elbow: 90 }).left_elbow).toBeCloseTo(Math.PI / 2, 12);
  });

  it('ml10.wiring.fault: control-host chuyển simM1LiteFault tới runtime có; không có thì runtime.invalid_argument', async () => {
    const seen: unknown[] = [];
    const fwd = m1LiteFaultOf({
      simM1LiteFault: (p: unknown) => {
        seen.push(p);
        return Promise.resolve();
      },
    });
    await fwd({ role: 'follower', fault: 'wheel_stall' });
    expect(seen).toEqual([{ role: 'follower', fault: 'wheel_stall' }]);
    await expect(
      m1LiteFaultOf({})({ role: 'follower', fault: 'lift_stall' }),
    ).rejects.toMatchObject({ code: 'runtime.invalid_argument' });
    // Bản giả: chỉ nhận none.
    const h = handlersOf(
      new FakeRuntime(() => undefined, { now: () => 0, every: () => () => undefined }),
    );
    await expect(h.simM1LiteFault({ role: 'follower', fault: 'none' })).resolves.toBeUndefined();
    await expect(h.simM1LiteFault({ role: 'follower', fault: 'lift_stall' })).rejects.toMatchObject(
      { code: 'runtime.invalid_argument' },
    );
  });

  it('ml10.wiring.i18n: ba bước calibrate.m1lite có câu riêng, khác SO-101', () => {
    for (const k of ['prepare', 'center', 'range']) {
      const lite = STEP_TEXTS[`calibrate.m1lite.${k}`];
      expect(lite, k).toBeDefined();
      expect(lite!.body).not.toBe(STEP_TEXTS[`calibrate.so101.${k}`]!.body);
    }
  });
});

function memory(): KeyValue {
  const m = new Map<string, string>();
  return {
    getItem: (k) => m.get(k) ?? null,
    setItem: (k, v) => void m.set(k, v),
    removeItem: (k) => void m.delete(k),
  };
}

describe('ml10.second: bước nối leader thứ hai ở Platform', () => {
  it('ml10.second.flow: lưu calibration của vai trò leader làm leader_b, nối kèm file, ngắt', async () => {
    const rt = new FakeRuntime(() => undefined, { now: () => 0, every: () => () => undefined });
    const h = handlersOf(rt) as Record<string, (p: unknown) => Promise<unknown>>;
    const sent: { method: string; params: unknown }[] = [];
    let second: unknown = null;
    const client = {
      ready: Promise.resolve({ contractsVersion: 2 }),
      on: () => () => undefined,
      call: async (method: string, params: unknown) => {
        sent.push({ method, params });
        if (method === 'connectSecondLeader') {
          second = { role: 'leader', type: 'so101_leader', calibrated: true, torque: false };
          return second;
        }
        if (method === 'getSecondLeader') return second;
        if (method === 'disconnectSecondLeader') {
          second = null;
          return undefined;
        }
        try {
          return await h[method]!(params);
        } catch (e) {
          throw e instanceof RpcError ? e : new RpcError('runtime.handler_failed', String(e));
        }
      },
    } as unknown as ControlClient;
    const kv = memory();
    const s = new Studio(
      () => ({ client, dispose: () => undefined }),
      new CalibrationStore(MOTORS, kv),
      null,
      null,
      new DeviceCalibrationStore(memory()),
    );
    s.start();
    await new Promise((r) => setTimeout(r, 0));
    // Chưa có file: không nối, không gọi runtime.
    expect(await s.connectSecondLeader('fake')).toBe(false);
    expect(sent.some((c) => c.method === 'connectSecondLeader')).toBe(false);
    // Chưa có leader đã calibrate: không lưu.
    expect(await s.saveLeaderAsSecond()).toBe(false);
    await s.connect('leader', 'fake', undefined, 'so101_leader');
    await rt.simPresetCalibration('leader');
    await s.refreshArm('leader');
    expect(await s.saveLeaderAsSecond()).toBe(true);
    expect(s.getSnapshot().secondLeaderFile).toBe(true);
    expect(
      kv.getItem('faibotic.calibration/teleoperators/so101_leader/leader_b.json'),
    ).not.toBeNull();
    expect(await s.connectSecondLeader('fake')).toBe(true);
    const req = sent.find((c) => c.method === 'connectSecondLeader')!.params as {
      type: string;
      buses: unknown;
      calibration: Record<string, unknown>;
    };
    expect(req.type).toBe('so101_leader');
    expect(req.buses).toEqual({ main: { kind: 'fake' } });
    expect(Object.keys(req.calibration)).toEqual([...MOTORS]);
    expect(s.getSnapshot().secondLeader?.source).toBe('fake');
    await s.disconnectSecondLeader();
    expect(s.getSnapshot().secondLeader).toBeNull();
  });
});

describe('ml10.cameras: bản gọn thiếu camera', () => {
  it('ml10.cameras.missing: camera thiếu theo thứ tự chuẩn; đủ bộ thì rỗng', () => {
    expect(liteMissingCameras([])).toEqual(['forward', 'wrist_left', 'wrist_right']);
    expect(liteMissingCameras(['wrist_right', 'forward'])).toEqual(['wrist_left']);
    expect(liteMissingCameras(['forward', 'wrist_left', 'wrist_right', 'up'])).toEqual([]);
  });
});

describe('m1lite.station.calibration: một bộ calibration tay cho cả hai chế độ (mục 1.3 điều 3)', () => {
  const cal = (id: number, off: number) => ({
    id,
    drive_mode: 0,
    homing_offset: off,
    range_min: 1000 + off,
    range_max: 3000 + off,
  });
  const desc = (type: string): ArmDescription => {
    const d = m1LiteDescription({ layout: 'single', base: false });
    return type === 'faibot_m1_lite'
      ? { ...d, role: 'follower' }
      : {
          ...d,
          role: 'follower',
          type,
          auxServos: [],
          joints: d.joints.filter((j) => j.key === undefined && j.command !== 'velocity'),
        };
  };

  it('station.cal.dir: trạm bàn đọc/ghi robots/faibot_m1_lite (chung với robot di động), chỉ mục tay, giữ mục bánh', () => {
    const kv = memory();
    const s = new Studio(
      () => ({ client: {} as ControlClient, dispose: () => undefined }),
      new CalibrationStore(MOTORS, kv),
      null,
      null,
      new DeviceCalibrationStore(memory()),
    );
    const setDevices = (d: ArmDescription) =>
      (s as unknown as { set(p: object): void }).set({ devices: { follower: d } });
    const mobile = desc('faibot_m1_lite');
    const station = desc('faibot_m1_lite_tram_ban');
    expect(station.joints.map((j) => j.name)).toHaveLength(12);
    // calibrate ở robot di động: 12 tay + 3 bánh
    setDevices(mobile);
    const spec = s.calibrationSpec('follower')!;
    expect(spec.type).toBe('faibot_m1_lite');
    const full = Object.fromEntries(spec.motors.map((m, i) => [m, cal(i + 1, i)]));
    s.saveCalibration('follower', full);
    const key = 'faibotic.calibration/robots/faibot_m1_lite/follower_a.json';
    expect(Object.keys(JSON.parse(kv.getItem(key)!) as object)).toHaveLength(15);
    // đổi sang trạm bàn: cùng file, đọc 12 mục tay trùng hệt, không cần hỏi lại
    setDevices(station);
    const tspec = s.calibrationSpec('follower')!;
    expect(tspec).toMatchObject({ type: 'faibot_m1_lite', keepOthers: true });
    expect(tspec.motors).toHaveLength(12);
    const store = new CalibrationStore(MOTORS, kv);
    const got = store.get('follower', 'follower_a', tspec)!;
    expect(Object.keys(got)).toEqual(tspec.motors);
    const servo = Object.fromEntries(tspec.motors.map((m) => [m, full[m]!]));
    expect(decideOnConnect(got, servo).kind).toBe('ok');
    // calibrate lại ở trạm bàn: thay mục tay, mục bánh còn nguyên, thứ tự khoá giữ
    const arm2 = Object.fromEntries(tspec.motors.map((m, i) => [m, cal(i + 1, 50 + i)]));
    s.saveCalibration('follower', arm2);
    const after = JSON.parse(kv.getItem(key)!) as Record<string, { homing_offset: number }>;
    expect(Object.keys(after)).toEqual(Object.keys(full));
    expect(after['base_left_wheel']).toEqual(full['base_left_wheel']);
    expect(after['arm_left_gripper']!.homing_offset).toBe(arm2['arm_left_gripper']!.homing_offset);
    expect(
      kv.getItem('faibotic.calibration/robots/faibot_m1_lite_tram_ban/follower_a.json'),
    ).toBeNull();
  });
});

describe('m1lite.fake.tram_ban: runtime giả có biến thể Trạm bàn (e2e bản giả phủ được)', () => {
  it('fake.tram_ban: loại faibot_m1_lite_tram_ban → 12 khớp tay, không bánh/lift; calibration 12 mục; không chặn ghi vì lift; homeLift bị từ chối', async () => {
    const rt = new FakeRuntime(() => undefined, { now: () => 0, every: () => () => undefined });
    const info = await rt.connect({
      role: 'follower',
      type: M1_LITE_TRAM_BAN_TYPE,
      buses: { left: { kind: 'fake' }, right: { kind: 'fake' } },
    });
    expect(info.type).toBe(M1_LITE_TRAM_BAN_TYPE);
    const d = (await rt.describeArm('follower'))!;
    expect(d.type).toBe(M1_LITE_TRAM_BAN_TYPE);
    expect(d.joints.map((j) => j.name)).toEqual(
      ['left', 'right'].flatMap((s) =>
        ['shoulder_pan', 'shoulder_lift', 'elbow_flex', 'wrist_flex', 'wrist_roll', 'gripper'].map(
          (j) => `arm_${s}_${j}`,
        ),
      ),
    );
    expect(d.auxServos).toEqual([]);
    expect(d.capabilities?.lift).toBeUndefined();
    expect(d.capabilities?.base).toBeUndefined();
    await rt.simPresetCalibration('follower');
    expect((await rt.getArm('follower'))?.calibrated).toBe(true);
    // lift `none` như runtime thật (không có khớp lift), không phải `locked`: màn Ghi không chặn
    expect((await rt.getMotion()).lift).toBe('none');
    await expect(rt.homeLift()).rejects.toMatchObject({ code: 'runtime.invalid_argument' });
    await expect(rt.startRecord({ task: 't' })).rejects.not.toMatchObject({
      code: 'hal.lift_not_homed',
    });
    // robot di động vẫn như cũ: 16 khớp, có lift
    const rt2 = new FakeRuntime(() => undefined, { now: () => 0, every: () => () => undefined });
    await rt2.connect({
      role: 'follower',
      type: M1_LITE_TYPE,
      buses: { left: { kind: 'fake' }, right: { kind: 'fake' } },
    });
    expect((await rt2.describeArm('follower'))!.joints).toHaveLength(16);
  });
});
