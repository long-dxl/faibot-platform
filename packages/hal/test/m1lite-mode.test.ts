// SPDX-License-Identifier: Apache-2.0
// Hai chế độ robot của `faibot_m1_lite` (docs/M1-LITE-lerobot.md mục 1.3): trạm bàn `tram_ban` (12 khớp tay, file
// không bánh/lift, loại `faibot_m1_lite_tram_ban`) và robot di động `di_dong` (mặc định, 16 chiều). Plugin thật trên
// robot ảo `VirtualM1Lite` (biến thể `tram_ban` của gói sim): một file cấu hình cho cả hai chế độ, khai báo 12 khớp,
// không gói nào tới ID bánh/lift ngoài PING lúc kết nối, dò lệch chế độ hai chiều và thấy một phần.
import { ManualClock, M1_LITE_SIM_LAYOUT_SAMPLES, VirtualM1Lite } from '@faibotic/sim';
import { FakeSerialTransport } from '@faibotic/transport';
import { describe, expect, it } from 'vitest';
import {
  createM1LitePlugin,
  m1LiteBusIds,
  m1LiteFeatureNames,
  m1LiteCalibrationServos,
  M1_LITE_FEATURES,
  M1_LITE_LAYOUT_SAMPLES,
  M1_LITE_MODE_MISMATCH,
  M1_LITE_ROBOT_TYPE,
  M1_LITE_TRAM_BAN_FEATURES,
  M1_LITE_TRAM_BAN_ROBOT_TYPE,
  m1LiteArmOnly,
  m1LiteMobileProbe,
  M1LiteLayoutError,
  parseM1LiteLayout,
  resolveM1LiteLayout,
  type M1LiteArmDevice,
  type M1LiteMode,
} from '../src/plugins/m1-lite/index.ts';
import { HalError } from '../src/errors.ts';

const PING = 0x01;
const READ = 0x02;
const SYNC_READ = 0x82;
const SYNC_WRITE = 0x83;
const MOBILE_IDS = [8, 9, 10, 11];

type Req = { id: number; instruction: number; params: Uint8Array };
function touched(r: Req): number[] {
  if (r.instruction === SYNC_READ) return [...r.params.slice(2)];
  if (r.instruction === SYNC_WRITE) {
    const len = r.params[1]!;
    const ids: number[] = [];
    for (let i = 2; i < r.params.length; i += len + 1) ids.push(r.params[i]!);
    return ids;
  }
  return [r.id];
}

/** Robot ảo `onBus` + plugin chế độ `mode`; trả bus để soi gói. */
async function setup(mode: M1LiteMode, onBus: 'tram_ban' | 'single', drop: string[] = []) {
  const clock = new ManualClock(0, { ordered: true });
  const lite = new VirtualM1Lite({ clock, layout: onBus });
  // `drop`: servo bánh/lift mất nguồn (vắng trên bus) để thử thấy một phần
  for (const servo of drop) lite.inject({ kind: 'power_loss', servo });
  const plugin = createM1LitePlugin({
    mode,
    clock: { now: () => clock.now(), sleep: (ms) => clock.sleep(ms) },
  });
  const transports: Record<string, FakeSerialTransport> = {};
  for (const b of lite.layout.buses) {
    transports[b] = new FakeSerialTransport(lite.bus(b));
    await transports[b].open({ baudRate: 1_000_000 });
  }
  const left = lite.bus('left') as unknown as { received: Req[] };
  return { clock, lite, plugin, transports, left };
}

describe('m1lite.mode.layout: một file cho cả hai chế độ', () => {
  it('mode.layout.arm_only: trạm bàn dùng phần tay của cùng file (cùng bus, ID); không bánh, lift; ID dò là bánh/lift của file', () => {
    const tb = resolveM1LiteLayout(undefined, 'tram_ban');
    const single = resolveM1LiteLayout();
    expect(single.mode).toBe('di_dong');
    expect(tb.mode).toBe('tram_ban');
    expect(tb.arm).toStrictEqual(single.arm);
    expect(tb.buses).toStrictEqual(single.buses);
    expect(tb.wheels).toStrictEqual({});
    expect(tb.lift).toBeNull();
    expect(m1LiteArmOnly(single)).toStrictEqual(tb);
    expect(m1LiteBusIds(tb)).toStrictEqual({ left: [1, 2, 3, 4, 6, 7], right: [1, 2, 3, 4, 6, 7] });
    expect(m1LiteCalibrationServos(tb).map((s) => s.name)).toHaveLength(12);
    expect(m1LiteFeatureNames(tb)).toStrictEqual(M1_LITE_FEATURES.slice(0, 12));
    expect(m1LiteFeatureNames(single)).toStrictEqual(M1_LITE_FEATURES);
    expect(m1LiteMobileProbe()).toEqual(
      ['base_left_wheel', 'base_back_wheel', 'base_right_wheel', 'lift_axis'].map((name, i) => ({
        name,
        bus: 'left',
        id: MOBILE_IDS[i],
      })),
    );
    // tay ghép đôi: trạm bàn giữ servo B
    const p = resolveM1LiteLayout(M1_LITE_LAYOUT_SAMPLES.paired, 'tram_ban');
    expect(m1LiteBusIds(p)['left']).toEqual([1, 2, 3, 4, 6, 7, 12, 13]);
  });

  it('mode.layout.same_checks: file thiếu bánh/lift bị từ chối ở cả hai chế độ (cùng mã lỗi với bộ kiểm Python)', () => {
    const {
      wheels: _w,
      lift: _l,
      ...rest
    } = M1_LITE_LAYOUT_SAMPLES.single as Record<string, unknown>;
    const r = parseM1LiteLayout(rest);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.issues.map((i) => [i.code, i.path])).toEqual([
        ['layout.missing_field', 'wheels'],
        ['layout.missing_field', 'lift'],
      ]);
    }
    for (const m of ['tram_ban', 'di_dong'] as const) {
      expect(() => resolveM1LiteLayout(rest, m)).toThrow(M1LiteLayoutError);
    }
  });

  it('mode.layout.sim: robot ảo trạm bàn của gói sim có đúng phần tay của mẫu single, không bánh, không lift', () => {
    const plugin = M1_LITE_LAYOUT_SAMPLES.single as Record<string, unknown>;
    const sim = M1_LITE_SIM_LAYOUT_SAMPLES.tram_ban as Record<string, unknown>;
    expect(sim['buses']).toStrictEqual(plugin['buses']);
    expect(JSON.parse(JSON.stringify(sim['arm']))).toStrictEqual(plugin['arm']);
    expect('wheels' in sim || 'lift' in sim).toBe(false);
  });
});

describe('m1lite.mode.decl: plugin trạm bàn', () => {
  it('mode.decl: loại faibot_m1_lite_tram_ban, 12 khớp tay đúng thứ tự, không trục đế, không lift, không bánh', () => {
    const p = createM1LitePlugin({ mode: 'tram_ban' });
    expect(p.type).toBe(M1_LITE_TRAM_BAN_ROBOT_TYPE);
    expect(p.joints.map((j) => j.key ?? `${j.name}.pos`)).toStrictEqual(M1_LITE_TRAM_BAN_FEATURES);
    expect(M1_LITE_TRAM_BAN_FEATURES).toStrictEqual(M1_LITE_FEATURES.slice(0, 12));
    expect(p.joints.some((j) => j.command === 'velocity' || j.locked === true)).toBe(false);
    expect(p.auxServos).toEqual([]);
    expect(p.capabilities.base).toBeUndefined();
    expect(p.capabilities.lift).toBeUndefined();
    // mặc định giữ di_dong
    expect(createM1LitePlugin().type).toBe(M1_LITE_ROBOT_TYPE);
    expect(createM1LitePlugin().joints).toHaveLength(16);
  });

  it('mode.decl.reject: trạm bàn nhận tuỳ chọn base/lift, hay chế độ lạ → ném khi tạo plugin', () => {
    const lift = {} as never;
    expect(() => createM1LitePlugin({ mode: 'tram_ban', lift })).toThrow(TypeError);
    expect(() => createM1LitePlugin({ mode: 'tram_ban', base: {} as never })).toThrow(TypeError);
    expect(() => createM1LitePlugin({ mode: 'x' as M1LiteMode })).toThrow(TypeError);
    // cùng file single, paired cho trạm bàn
    expect(
      createM1LitePlugin({ mode: 'tram_ban', layout: M1_LITE_LAYOUT_SAMPLES.paired }).joints,
    ).toHaveLength(12);
  });
});

describe('m1lite.mode.io: trạm bàn trên robot ảo trạm bàn', () => {
  it('mode.io.flow: kết nối, calibration 12 servo, configure, readState 12 khoá, lệnh tay; ngoài PING lúc kết nối không gói nào tới ID 8–11', async () => {
    const { lite, plugin, transports, left } = await setup('tram_ban', 'tram_ban');
    const dev = (await plugin.connect({ transports })) as M1LiteArmDevice;
    const atConnect = left.received.length;
    const probes = left.received.filter((r) => MOBILE_IDS.includes(r.id));
    expect(probes.map((r) => r.instruction).every((i) => i === PING)).toBe(true);
    expect(new Set(probes.map((r) => r.id))).toEqual(new Set(MOBILE_IDS));
    expect(dev.mode).toBe('tram_ban');
    const cal = lite.calibration();
    expect(Object.keys(cal)).toHaveLength(12);
    await dev.applyCalibration(cal);
    await dev.configure();
    const s = await dev.readState();
    expect(Object.keys(s)).toStrictEqual(M1_LITE_TRAM_BAN_FEATURES);
    await dev.sendAction({ 'arm_left_gripper.pos': 20, 'arm_right_elbow_flex.pos': 5 });
    await expect(dev.sendAction({ 'x.vel': 0 })).rejects.toMatchObject({
      code: 'hal.motor_missing',
    });
    await expect(dev.sendAction({ 'lift_axis.height_mm': 10 })).rejects.toMatchObject({
      code: 'hal.motor_missing',
    });
    await expect(dev.homeLift()).rejects.toMatchObject({ code: 'hal.lift_not_homed' });
    const report = await dev.emergencyTorqueOff();
    expect(report.confirmed).toBe(true);
    expect(await dev.velocityStop).toBe(false);
    dev.resume();
    await dev.setTorque(false);
    await dev.disconnect();
    const after = left.received.slice(atConnect);
    expect(after.filter((r) => touched(r).some((id) => MOBILE_IDS.includes(id)))).toEqual([]);
  });
});

describe('m1lite.mode.mismatch: dò lệch chế độ lúc kết nối (hai chiều)', () => {
  it('mode.mismatch.tram_ban_on_mobile: chọn trạm bàn mà bus có bánh/lift → hal.config_mismatch, suggest di_dong; chỉ PING/đọc Model_Number tới 8–11, không ghi gì', async () => {
    const { plugin, transports, left } = await setup('tram_ban', 'single');
    const e = await plugin.connect({ transports }).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(HalError);
    expect(e).toMatchObject({
      code: 'hal.config_mismatch',
      detail: {
        reason: M1_LITE_MODE_MISMATCH,
        mode: 'tram_ban',
        suggested_mode: 'di_dong',
        found: 'base_left_wheel,base_back_wheel,base_right_wheel,lift_axis',
        missing: '',
      },
    });
    expect(left.received.every((r) => r.instruction === PING || r.instruction === READ)).toBe(true);
  });

  it('mode.mismatch.mobile_on_tram_ban: chọn robot di động mà không thấy bánh, lift → hal.config_mismatch, suggest tram_ban; không ghi gì', async () => {
    const { plugin, transports, left } = await setup('di_dong', 'tram_ban');
    const e = await plugin.connect({ transports }).catch((x: unknown) => x);
    expect(e).toMatchObject({
      code: 'hal.config_mismatch',
      detail: {
        reason: M1_LITE_MODE_MISMATCH,
        mode: 'di_dong',
        suggested_mode: 'tram_ban',
        found: '',
        missing: 'base_left_wheel,base_back_wheel,base_right_wheel,lift_axis',
      },
    });
    expect(left.received.every((r) => r.instruction === PING)).toBe(true);
  });

  it('mode.mismatch.partial: robot di động thiếu một phần bánh/lift → hal.config_mismatch không gợi ý chế độ', async () => {
    const { plugin, transports } = await setup('di_dong', 'single', [
      'base_back_wheel',
      'lift_axis',
    ]);
    const e = await plugin.connect({ transports }).catch((x: unknown) => x);
    expect(e).toMatchObject({
      code: 'hal.config_mismatch',
      detail: { found: 'base_left_wheel,base_right_wheel', missing: 'base_back_wheel,lift_axis' },
    });
    expect((e as HalError).detail).not.toHaveProperty('suggested_mode');
  });

  it('mode.mismatch.match: đúng chế độ thì kết nối được ở cả hai chiều', async () => {
    for (const [m, b] of [
      ['tram_ban', 'tram_ban'],
      ['di_dong', 'single'],
    ] as const) {
      const { plugin, transports } = await setup(m, b);
      const dev = await plugin.connect({ transports });
      await dev.disconnect();
    }
  });
});
