// SPDX-License-Identifier: Apache-2.0
// ML.10 (phần unit): bảng ghép, phím jog, nguồn lệnh UI (deadman, gửi lại, số thứ tự, dừng khẩn) và Faibot M1 bản gọn
// trên runtime giả (kết nối, calibrate theo servo của plugin, teleop không leader, đế khoá, lift, ghi bị chặn).
import { readFileSync } from 'node:fs';
import type { ArmDescription, ArmRole, MotionCommand, MotionStatus } from '@faibotic/contracts';
import { describe, expect, it } from 'vitest';
import { FakeRuntime } from './fake-runtime.ts';
import { m1LiteCalServos, m1LiteDescription } from './fake-m1lite.ts';
import {
  M1_LITE_TYPE,
  jogBindings,
  m1LiteMap,
  m1LiteMotionConfig,
  partsOf,
  recordBlockedByLift,
} from './m1lite.ts';
import { MotionInput, PAD } from './motion-input.ts';
import { lerobotServoNames, servoRows } from './robots.ts';
import type { ControlEvents } from './session.ts';

const desc = (base: boolean, layout: 'single' | 'paired' = 'single'): ArmDescription => ({
  role: 'follower',
  ...m1LiteDescription({ layout, base }),
});

describe('ML.10.map: bảng ghép theo chế độ, từ mô tả của plugin', () => {
  it('không leader: 12 khớp tay jog, đế chỉ khi có base, lift khi có lift', () => {
    const locked = m1LiteMap(desc(false), 'keys');
    expect(locked.rules).toEqual([]);
    expect(locked.motion).toHaveLength(13);
    expect(locked.motion).toContain('lift_axis');
    expect(locked.motion).not.toContain('x');
    const open = m1LiteMap(desc(true), 'keys');
    expect(open.motion).toEqual(expect.arrayContaining(['x', 'y', 'theta', 'lift_axis']));
    expect(open.motion).toHaveLength(16);
  });
  it('một leader: trái/phải; đối xứng đảo pan, wrist_roll tay phải; hai leader dùng leaderArm second', () => {
    const left = m1LiteMap(desc(false), 'left');
    expect(left.rules.map((r) => r.follower)).toEqual(partsOf(desc(false)).left.map((j) => j.name));
    expect(left.motion).toEqual(['lift_axis']);
    const mirror = m1LiteMap(desc(false), 'mirror');
    expect(mirror.rules.filter((r) => r.scale < 0).map((r) => r.follower)).toEqual([
      'arm_right_shoulder_pan',
      'arm_right_wrist_roll',
    ]);
    const dual = m1LiteMap(desc(false), 'dual');
    expect(dual.rules.filter((r) => r.leaderArm === 'second')).toHaveLength(6);
    expect(dual.rules.every((r) => r.scale === 1)).toBe(true);
    for (const m of [left, mirror, dual]) {
      const driven = new Set(m.rules.map((r) => r.follower));
      expect((m.motion ?? []).some((j) => driven.has(j))).toBe(false);
    }
  });
  it('phím jog: 12 phím cho một tay, không trùng bảng LeKiwi, không có q', () => {
    const b = jogBindings(desc(false), 'right');
    expect(b).toHaveLength(12);
    expect(b.every((x) => x.joint.startsWith('arm_right_'))).toBe(true);
    const cfg = m1LiteMotionConfig(desc(false), 'keys', 'left');
    const keys: string[] = [
      ...(Object.values(cfg.keymap) as string[]),
      ...(cfg.jog ?? []).map((x) => x.key),
    ];
    expect(new Set(keys).size).toBe(keys.length);
    expect(keys).not.toContain('q');
    expect(cfg.resendMs).toBeLessThanOrEqual(250 / 3);
  });
  it('servo và file calibration lấy từ cấu hình: đơn 12 + 3 bánh, ghép đôi thêm 4 servo B', () => {
    expect(lerobotServoNames(desc(false))).toHaveLength(15);
    const paired = lerobotServoNames(desc(false, 'paired'));
    expect(paired).toHaveLength(19);
    expect(paired).toContain('arm_left_shoulder_lift_b');
    expect(paired).not.toContain('lift_axis');
    // Trục vận tốc ảo không có dòng servo; lift có dòng nhưng không đo.
    const rows = servoRows(desc(true));
    expect(rows.some((r) => r.servo === 'x')).toBe(false);
    expect(rows.find((r) => r.servo === 'lift_axis')).toMatchObject({
      lift: true,
      measured: false,
    });
    expect(rows.filter((r) => r.kind === 'aux').every((r) => !r.locked)).toBe(true);
    expect(
      servoRows(desc(false))
        .filter((r) => r.kind === 'aux')
        .every((r) => r.locked),
    ).toBe(true);
  });
  it('ghi bị chặn khi lift mở chưa về gốc; lift khoá vẫn ghi (cột lift = 0)', () => {
    expect(recordBlockedByLift('not_homed')).toMatch(/chưa về gốc/);
    expect(recordBlockedByLift('homing')).toMatch(/chưa về gốc/);
    expect(recordBlockedByLift('locked')).toBeNull();
    expect(recordBlockedByLift('ready')).toBeNull();
  });
});

describe('ML.10.parity: bản giả trùng file cấu hình servo mẫu của plugin', () => {
  for (const layout of ['single', 'paired'] as const) {
    it(layout, () => {
      const raw = JSON.parse(
        readFileSync(
          new URL(
            `../../../../packages/hal/src/plugins/m1-lite/layouts/${layout}.json`,
            import.meta.url,
          ),
          'utf8',
        ),
      ) as {
        arm: Record<
          string,
          { a: { bus: string; id: number; model: string }; b?: { id: number; sign: number } }
        >;
        wheels: Record<string, { bus: string; id: number; model: string }>;
        lift: { bus: string; id: number; model: string };
      };
      const d = desc(false, layout);
      for (const [name, j] of Object.entries(raw.arm)) {
        const spec = d.joints.find((x) => x.name === name)!;
        expect([spec.motorId, spec.model, spec.bus]).toEqual([j.a.id, j.a.model, j.a.bus]);
        const b = spec.servos?.[1];
        expect(b?.motorId).toBe(j.b?.id);
        if (j.b) expect(b?.mirrored).toBe(j.b.sign === -1);
      }
      expect(d.auxServos.map((s) => [s.name, s.motorId, s.model, s.bus])).toEqual(
        Object.entries(raw.wheels).map(([n, w]) => [n, w.id, w.model, w.bus]),
      );
      const lift = d.joints.find((j) => j.key === 'lift_axis.height_mm')!;
      expect([lift.motorId, lift.model, lift.bus]).toEqual([
        raw.lift.id,
        raw.lift.model,
        raw.lift.bus,
      ]);
      expect(m1LiteCalServos(layout).map((s) => s.name)).toEqual(lerobotServoNames(d));
    });
  }
});

function clock() {
  let t = 1_000_000;
  const fns = new Set<{ ms: number; next: number; fn: () => void }>();
  return {
    now: () => t,
    every(ms: number, fn: () => void) {
      const e = { ms, next: t + ms, fn };
      fns.add(e);
      return () => void fns.delete(e);
    },
    advance(ms: number) {
      const end = t + ms;
      while (t < end) {
        t += 1;
        for (const e of [...fns]) {
          if (t >= e.next) {
            e.next += e.ms;
            e.fn();
          }
        }
      }
    },
  };
}

function input(base = true) {
  const c = clock();
  const sent: MotionCommand[] = [];
  const d = desc(base);
  const inp = new MotionInput({
    config: m1LiteMotionConfig(d, 'keys', 'left'),
    enable: { base, lift: true, jog: true },
    padJoints: partsOf(d).left.map((j) => `${j.name}.pos`),
    ttlMs: 200,
    timers: c,
    send: (x) => sent.push(x),
  });
  return { c, sent, inp };
}

describe('ML.10.deadman: nguồn lệnh UI', () => {
  it('giữ phím: gửi ngay rồi gửi lại mỗi 50 ms, số thứ tự tăng, có hạn sống; nhả: dừng ngay', () => {
    const { c, sent, inp } = input();
    expect(inp.keyDown('w')).toBe(true);
    expect(sent.at(-1)).toMatchObject({ source: 'keyboard', deadman: true, base: { x: 0.1 } });
    c.advance(200);
    expect(sent.length).toBe(5);
    expect(sent.map((s) => s.seq)).toEqual([0, 1, 2, 3, 4]);
    expect(sent.every((s) => s.ttlMs === 200)).toBe(true);
    inp.keyUp('w');
    expect(sent.at(-1)).toMatchObject({ deadman: false });
    const n = sent.length;
    c.advance(200);
    expect(sent.length).toBe(n);
  });
  it('mất tiêu điểm, tab ẩn: dừng ngay cả hai nguồn; rút gamepad, thả deadman: dừng ngay', () => {
    const { sent, inp } = input();
    inp.keyDown('w');
    inp.releaseAll();
    expect(sent.slice(-2).map((s) => [s.source, s.deadman])).toEqual([
      ['keyboard', false],
      ['gamepad', false],
    ]);
    const held: boolean[] = [];
    held[PAD.deadman] = true;
    inp.gamepad({ buttons: held, axes: [0, -1, 0, 0] });
    expect(sent.at(-1)).toMatchObject({ source: 'gamepad', deadman: true, base: { x: 0.1 } });
    inp.gamepad({ buttons: [], axes: [0, -1, 0, 0] });
    expect(sent.at(-1)).toMatchObject({ source: 'gamepad', deadman: false });
    inp.gamepad({ buttons: held, axes: [0, -1, 0, 0] });
    inp.gamepadGone();
    expect(sent.at(-1)).toMatchObject({ source: 'gamepad', deadman: false });
  });
  it('vùng chết gamepad áp trước khi gửi; RB chuyển cần sang khớp tay', () => {
    const { sent, inp } = input();
    const b: boolean[] = [];
    b[PAD.deadman] = true;
    inp.gamepad({ buttons: b, axes: [0.1, -0.1, 0.05, 0] });
    expect(sent.at(-1)!.base).toEqual({ x: 0, y: 0, theta: 0 });
    b[PAD.armShift] = true;
    inp.gamepad({ buttons: b, axes: [0, -1, 0, 0] });
    expect(sent.at(-1)!.joints).toEqual({ 'arm_left_shoulder_lift.pos': 30 });
  });
  it('đế khoá: phím đế không phải lệnh; jog và lift vẫn đi', () => {
    const { sent, inp } = input(false);
    expect(inp.keyDown('w')).toBe(false);
    expect(sent).toHaveLength(0);
    inp.keyDown('2');
    expect(sent.at(-1)).toMatchObject({ joints: { 'arm_left_shoulder_pan.pos': 30 } });
    expect(sent.at(-1)!.base).toBeUndefined();
    inp.keyDown('u');
    expect(sent.at(-1)).toMatchObject({ liftMmPerS: 150 });
  });
  it('dừng khẩn: dừng ngay, phím còn giữ không chạy lại; thả hết rồi bấm lại mới chạy', () => {
    const { c, sent, inp } = input();
    inp.keyDown('w');
    inp.estop();
    expect(inp.awaitingRelease).toBe(true);
    expect(sent.at(-1)).toMatchObject({ deadman: false });
    inp.keyDown('a');
    c.advance(200);
    expect(sent.filter((s) => s.deadman && s.seq > 0 && s.base?.y)).toHaveLength(0);
    inp.keyUp('a');
    expect(inp.awaitingRelease).toBe(true);
    inp.keyUp('w');
    expect(inp.awaitingRelease).toBe(false);
    inp.keyDown('w');
    expect(sent.at(-1)).toMatchObject({ deadman: true });
  });
  it('mức tốc độ r/f; số thứ tự khởi từ lastSeq của runtime', () => {
    const { sent, inp } = input();
    inp.syncSeq({ keyboard: 41 });
    inp.keyDown('r');
    inp.keyDown('w');
    expect(sent.at(-1)).toMatchObject({ seq: 42, base: { x: 0.2 } });
  });
});

type Ev = { event: keyof ControlEvents; payload: unknown };

function rig(base: boolean) {
  let t = 1_000_000;
  const fns: (() => void)[] = [];
  const events: Ev[] = [];
  const rt = new FakeRuntime((event, payload) => events.push({ event, payload }), {
    now: () => t,
    every: (_ms, fn) => {
      fns.push(fn);
      return () => fns.splice(fns.indexOf(fn), 1);
    },
  });
  rt.setM1LiteVariant({ layout: 'single', base });
  const advance = (ms: number) => {
    for (let i = 0; i < Math.round(ms / (1000 / 30)); i++) {
      t += 1000 / 30;
      for (const f of [...fns]) f();
    }
  };
  const last = (role: ArmRole): Record<string, number> => {
    const e = events.filter(
      (x) => x.event === 'runtime.joints' && (x.payload as { role: string }).role === role,
    );
    return (e.at(-1)!.payload as { values: Record<string, number> }).values;
  };
  let seq = 0;
  const cmd = (c: Partial<MotionCommand>): MotionCommand => ({
    source: 'keyboard',
    seq: seq++,
    t,
    ttlMs: 200,
    deadman: true,
    ...c,
  });
  const motion = () =>
    events.filter((e) => e.event === 'runtime.motion').at(-1)!.payload as MotionStatus;
  return { rt, events, advance, last, cmd, motion, now: () => t };
}

const fake = { main: { kind: 'fake' as const } };

async function liteRig(base: boolean) {
  const r = rig(base);
  await r.rt.connect({ role: 'follower', type: M1_LITE_TYPE, buses: fake });
  return r;
}

describe('ML.10.fake: Faibot M1 bản gọn trên runtime giả', () => {
  it('calibrate kiểu SO-101 cho mọi servo của cấu hình, file LeRobot có 3 bánh 0–4095', async () => {
    const { rt, advance } = await liteRig(false);
    expect((await rt.listCalibrationSteps('follower')).map((s) => s.id)).toEqual([
      'prepare',
      'center',
      'range',
    ]);
    await rt.runCalibrationStep({ role: 'follower', stepId: 'prepare' });
    await rt.runCalibrationStep({ role: 'follower', stepId: 'center' });
    await rt.runCalibrationStep({ role: 'follower', stepId: 'range' });
    advance(3500);
    await rt.stopCalibrationRange('follower');
    const cal = await rt.finishCalibration('follower');
    expect(Object.keys(cal)).toEqual(lerobotServoNames(desc(false)));
    expect(cal['base_back_wheel']).toEqual({
      id: 9,
      drive_mode: 0,
      homing_offset: 0,
      range_min: 0,
      range_max: 4095,
    });
    expect(cal['arm_left_wrist_roll']).toMatchObject({ range_min: 0, range_max: 4095 });
    expect((await rt.getArm('follower'))!.calibrated).toBe(true);
  });

  it('teleop không leader: jog tay, đế khoá giữ 0, lift phải về gốc', async () => {
    const r = await liteRig(false);
    await r.rt.simPresetCalibration('follower');
    const d = (await r.rt.describeArm('follower'))!;
    await r.rt.startTeleop({ map: m1LiteMap(d, 'keys'), fps: 30 });
    r.advance(100);
    expect(r.motion().baseLocked).toBe('no_base');
    expect(r.motion().lift).toBe('not_homed');
    const before = r.last('follower')['arm_left_shoulder_pan.pos']!;
    for (let i = 0; i < 10; i++) {
      await r.rt.setMotionCommand(
        r.cmd({ base: { x: 0.3, y: 0, theta: 0 }, joints: { 'arm_left_shoulder_pan.pos': 30 } }),
      );
      r.advance(50);
    }
    const v = r.last('follower');
    expect(v['arm_left_shoulder_pan.pos']! - before).toBeGreaterThan(5);
    expect(v['x.vel']).toBe(0);
    // Lift chưa về gốc: lệnh lift báo lỗi, độ cao không đổi; ghi bị chặn ở runtime.
    const h0 = v['lift_axis.height_mm'];
    await r.rt.setMotionCommand(r.cmd({ liftMmPerS: 150 }));
    r.advance(100);
    expect(
      r.events.some(
        (e) =>
          e.event === 'runtime.error' &&
          (e.payload as { code: string }).code === 'hal.lift_not_homed',
      ),
    ).toBe(true);
    expect(r.last('follower')['lift_axis.height_mm']).toBe(h0);
    await expect(r.rt.startRecord({ task: 'x' })).rejects.toMatchObject({
      code: 'hal.lift_not_homed',
    });
    await r.rt.homeLift();
    r.advance(1500);
    expect(r.motion().lift).toBe('ready');
    for (let i = 0; i < 10; i++) {
      await r.rt.setMotionCommand(r.cmd({ liftMmPerS: 150 }));
      r.advance(50);
    }
    expect(r.last('follower')['lift_axis.height_mm']).toBeGreaterThan(40);
  });

  it('có trần: đế chạy khi giữ, kẹp theo trần; watchdog 250 ms dừng; dừng khẩn đòi thả', async () => {
    const r = await liteRig(true);
    await r.rt.simPresetCalibration('follower');
    const d = (await r.rt.describeArm('follower'))!;
    await r.rt.startTeleop({ map: m1LiteMap(d, 'keys'), fps: 30 });
    expect(r.motion().baseLocked).toBe('lift_not_homed');
    await r.rt.homeLift();
    r.advance(1500);
    expect(r.motion().baseLocked).toBe(false);
    for (let i = 0; i < 20; i++) {
      await r.rt.setMotionCommand(r.cmd({ base: { x: 1, y: 0, theta: 0 } }));
      r.advance(50);
    }
    expect(r.last('follower')['x.vel']).toBeCloseTo(0.3, 5);
    // Mất lệnh (không gửi lại): watchdog, phanh về 0.
    r.advance(1500);
    expect(r.last('follower')['x.vel']).toBe(0);
    expect(
      r.events.some(
        (e) =>
          e.event === 'runtime.error' &&
          (e.payload as { code: string }).code === 'hal.base_watchdog',
      ),
    ).toBe(true);
    // Lệnh cũ (seq lùi) bị bỏ.
    const old = r.cmd({ base: { x: 1, y: 0, theta: 0 } });
    await r.rt.setMotionCommand(r.cmd({ deadman: false }));
    expect(await r.rt.setMotionCommand(old)).toMatchObject({
      accepted: false,
      code: 'runtime.motion_source_stale',
    });
    // Dừng khẩn khi đang giữ: lệnh giữ bị bỏ tới khi nhả; lift mất gốc.
    await r.rt.setMotionCommand(r.cmd({ base: { x: 1, y: 0, theta: 0 } }));
    r.advance(100);
    const stopping = r.rt.estop();
    expect(await r.rt.setMotionCommand(r.cmd({ base: { x: 1, y: 0, theta: 0 } }))).toMatchObject({
      accepted: false,
      code: 'runtime.motion_locked',
    });
    r.advance(200);
    await stopping;
    expect(r.motion().lift).toBe('not_homed');
    expect(r.last('follower')['x.vel']).toBe(0);
    await r.rt.setMotionCommand(r.cmd({ deadman: false }));
    await r.rt.reset();
    await r.rt.startTeleop({ map: m1LiteMap(d, 'keys'), fps: 30 });
    expect(await r.rt.setMotionCommand(r.cmd({ base: { x: 1, y: 0, theta: 0 } }))).toMatchObject({
      accepted: true,
    });
  });

  it('xung đột: hai nguồn cùng lái đế khác 0 thì dừng; một nguồn chỉ giữ 0 thì không', async () => {
    const r = await liteRig(true);
    await r.rt.simPresetCalibration('follower');
    const d = (await r.rt.describeArm('follower'))!;
    await r.rt.startTeleop({ map: m1LiteMap(d, 'keys'), fps: 30 });
    await r.rt.homeLift();
    r.advance(1500);
    const pad = (base: { x: number; y: number; theta: number }, seq: number): MotionCommand => ({
      source: 'gamepad',
      seq,
      t: r.now(),
      ttlMs: 200,
      deadman: true,
      base,
    });
    await r.rt.setMotionCommand(r.cmd({ base: { x: 0.1, y: 0, theta: 0 } }));
    expect(await r.rt.setMotionCommand(pad({ x: 0, y: 0, theta: 0 }, 0))).toMatchObject({
      accepted: true,
    });
    expect(await r.rt.setMotionCommand(pad({ x: -0.1, y: 0, theta: 0 }, 1))).toMatchObject({
      code: 'runtime.motion_source_conflict',
    });
    r.advance(50);
    expect(r.motion().baseLocked).toBe('conflict');
  });

  it('chế độ một leader cần leader; hai leader cần leader thứ hai', async () => {
    const r = await liteRig(false);
    await r.rt.simPresetCalibration('follower');
    const d = (await r.rt.describeArm('follower'))!;
    const start = (mode: 'left' | 'dual') =>
      (async () => r.rt.startTeleop({ map: m1LiteMap(d, mode), fps: 30 }))();
    await expect(start('left')).rejects.toMatchObject({
      code: 'runtime.invalid_state',
    });
    await r.rt.connect({ role: 'leader', type: 'so101_leader', buses: fake });
    await r.rt.simPresetCalibration('leader');
    await expect(start('dual')).rejects.toMatchObject({
      code: 'runtime.invalid_joint_map',
    });
    await r.rt.startTeleop({ map: m1LiteMap(d, 'mirror'), fps: 30 });
    r.advance(100);
    const b = r.last('follower')['arm_right_shoulder_pan.pos'];
    r.advance(1000);
    expect(r.last('follower')['arm_right_shoulder_pan.pos']).not.toBe(b);
  });
});

describe('m1lite.station: chọn cấu hình robot (trạm bàn / robot di động)', () => {
  it('station.type: loại gửi trong connect theo cấu hình; cả hai là bản gọn; bus, cổng như nhau', async () => {
    const r = await import('./robots.ts');
    const m = await import('./m1lite.ts');
    expect(r.connectType('follower', 'faibot_m1_lite', 'tram_ban')).toBe('faibot_m1_lite_tram_ban');
    expect(r.connectType('follower', 'faibot_m1_lite')).toBe('faibot_m1_lite');
    expect(r.connectType('follower', 'so101_follower', 'tram_ban')).toBe('so101_follower');
    expect(r.connectType('leader', 'faibot_m1_lite', 'tram_ban')).toBe('so101_leader');
    expect(m.isM1Lite('faibot_m1_lite_tram_ban')).toBe(true);
    expect(m.stationOf('faibot_m1_lite_tram_ban')).toBe('tram_ban');
    expect(m.stationOf('faibot_m1_lite')).toBe('di_dong');
    expect(m.stationOf('so101_follower')).toBeNull();
    expect(Object.keys(r.connectBuses('faibot_m1_lite_tram_ban', 'fake'))).toEqual([
      'left',
      'right',
    ]);
    expect(r.portsNeeded('faibot_m1_lite_tram_ban')).toBe(2);
    expect(r.robotLabel('faibot_m1_lite_tram_ban')).toContain('trạm bàn');
    expect(r.lockedFeature('faibot_m1_lite_tram_ban', 'run')).toContain('12 chiều');
    expect(m.liteRecordNote('faibot_m1_lite_tram_ban')).toContain('faibot_m1_lite_tram_ban');
    expect(m.liteRecordNote('faibot_m1_lite')).toContain('16 chiều');
  });

  it('station.store: lưu cấu hình trên máy; giá trị lạ về robot di động', async () => {
    const r = await import('./robots.ts');
    const kv = new Map<string, string>();
    const store = {
      getItem: (k: string) => kv.get(k) ?? null,
      setItem: (k: string, v: string) => void kv.set(k, v),
    };
    expect(r.loadLiteStation(store)).toBe('di_dong');
    r.saveLiteStation('tram_ban', store);
    expect(r.loadLiteStation(store)).toBe('tram_ban');
    kv.set('faibotic.robot/m1lite-station', 'xyz');
    expect(r.loadLiteStation(store)).toBe('di_dong');
  });

  it('station.mismatch: câu tiếng Việt theo suggested_mode; thấy một phần thì câu kiểm dây', async () => {
    const { errorTextOf } = await import('../i18n/errors.vi.ts');
    const base = { code: 'hal.config_mismatch' as const };
    expect(
      errorTextOf({
        ...base,
        detail: { reason: 'm1_lite_mode_mismatch', suggested_mode: 'di_dong' },
      }).title,
    ).toContain('Robot di động');
    expect(
      errorTextOf({
        ...base,
        detail: { reason: 'm1_lite_mode_mismatch', suggested_mode: 'tram_ban' },
      }).title,
    ).toContain('trạm bàn');
    expect(
      errorTextOf({
        ...base,
        detail: { reason: 'm1_lite_mode_mismatch', found: 'base_left_wheel' },
      }).title,
    ).toContain('Thiếu một phần');
    expect(errorTextOf({ ...base, detail: {} }).title).toBe('Servo không nhận cấu hình vừa ghi');
  });

  it('station.worker_name: robot vật lý cố định của e2e đi qua tên worker, giữ cờ cấu hình test', async () => {
    const s = await import('./m1lite-sim.ts');
    const n = s.withLiteRobot(s.controlWorkerName('1'), 'tram_ban');
    expect(s.m1LiteTestConfigOf(n)).toBe(true);
    expect(s.m1LitePhysicalOf(n)).toBe('tram_ban');
    expect(s.m1LitePhysicalOf(s.withLiteRobot('control', 'abc'))).toBeUndefined();
    expect(s.m1LitePhysicalOf('control')).toBeUndefined();
  });
});
