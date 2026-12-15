// SPDX-License-Identifier: Apache-2.0
// ML.4: calibration của plugin `faibot_m1_lite` trùng LeRobot Python 0.6.1 từng bit, cho `sts3215`, `sts3095` (bảng vá,
// chưa xác minh trên servo thật), `sts3250`, cả bánh (offset 0, biên 0–4095). Fixture
// tools/compat/bus/fixtures/m1lite-calib.json sinh bằng LeRobot 0.6.1 (`gen_fixtures.py`, `m1lite_calib_fixture`):
// calibrate kiểu `FaibotM1Lite.calibrate` trên hai bus giả với cùng trạng thái đầu, tư thế giữa, chuỗi tư thế ghi biên
// độ. Ở đây plugin TS chạy quy trình calibrate trên `VirtualStsBus` với cùng đầu vào rồi so:
// - chuỗi byte file calibration (`draccus.dump`, indent 4);
// - chuỗi giá trị thô ghi xuống Operating_Mode, Homing_Offset, Min/Max_Position_Limit từng servo, và giá trị cuối;
// - quy đổi bước ↔ độ (và %, kẹp RANGE_0_100; bánh RANGE_M100_100) theo bảng độ phân giải của plugin;
// - `readState` (Present_Position → độ/%) và `sendAction` (độ/% → Goal_Position trên dây, servo B theo dấu).
import type { LeRobotCalibration } from '@faibotic/contracts';
import { v0_6_1 } from '@faibotic/lerobot-compat';
import { ManualClock, VirtualStsBus } from '@faibotic/sim';
import { FakeSerialTransport } from '@faibotic/transport';
import { describe, expect, it } from 'vitest';
import fixtureJson from '../../../tools/compat/bus/fixtures/m1lite-calib.json' with { type: 'json' };
import {
  createM1LitePlugin,
  m1LiteBusIds,
  m1LiteCalibrationServos,
  m1LiteNormOf,
  m1LitePhysicalServos,
  resolveM1LiteLayout,
  M1_LITE_RESOLUTION,
  M1_LITE_SERVO_MODELS,
  type M1LiteArmDevice,
} from '../src/plugins/m1-lite/index.ts';

type Pose = Record<string, number>;

interface Case {
  readonly name: string;
  readonly layout: unknown;
  readonly scenario: {
    readonly init: Record<string, Pose & { readonly actual: number }>;
    readonly center: Pose;
    readonly range: readonly Pose[];
    readonly state: Pose;
    readonly action: Pose;
  };
  readonly calibration_json: string;
  readonly writes: Record<string, [string, number][]>;
  readonly registers: Record<string, Pose>;
  readonly normalize: Record<string, [number, number][]>;
  readonly unnormalize: Record<string, [number, number][]>;
  readonly state: Pose;
  readonly goals: Pose;
}

const fixture = fixtureJson as unknown as {
  readonly format: string;
  readonly lerobot_version: string;
  readonly sts3095: { model_number: number; resolution: number; verified: boolean };
  readonly cases: readonly Case[];
};

const WRITE = 0x03;
const SYNC_WRITE = 0x83;
/** Địa chỉ thanh ghi calibrate chạm tới (bảng STS/SMS của LeRobot 0.6.1). */
const CAL_REGS: Readonly<Record<number, string>> = {
  33: 'Operating_Mode',
  31: 'Homing_Offset',
  9: 'Min_Position_Limit',
  11: 'Max_Position_Limit',
};
const GOAL_POSITION = 42;

/** (id, địa chỉ, giá trị thô little-endian) của mọi WRITE và SYNC_WRITE host gửi, như `_host_writes` phía Python. */
function hostWrites(
  received: readonly { id: number; instruction: number; params: Uint8Array }[],
): [number, number, number][] {
  const le = (b: ArrayLike<number>) =>
    Array.from(b).reduce((acc, v, i) => acc + v * 2 ** (8 * i), 0);
  const out: [number, number, number][] = [];
  for (const r of received) {
    if (r.instruction === WRITE) out.push([r.id, r.params[0]!, le(r.params.slice(1))]);
    else if (r.instruction === SYNC_WRITE) {
      const [addr, n] = [r.params[0]!, r.params[1]!];
      for (let k = 2; k < r.params.length; k += n + 1) {
        out.push([r.params[k]!, addr, le(r.params.slice(k + 1, k + 1 + n))]);
      }
    }
  }
  return out;
}

async function rig(c: Case) {
  const layout = resolveM1LiteLayout(c.layout);
  const clock = new ManualClock();
  const phys = m1LitePhysicalServos(layout);
  const ids = m1LiteBusIds(layout);
  const buses: Record<string, VirtualStsBus> = {};
  for (const b of layout.buses) buses[b] = new VirtualStsBus({ ids: ids[b]!, clock });
  const servo = (name: string) => {
    const s = phys.find((x) => x.name === name)!;
    return buses[s.bus]!.servo(s.id)!;
  };
  for (const s of phys) {
    const v = servo(s.name);
    v.setRaw('Model_Number', M1_LITE_SERVO_MODELS[s.model]!.modelNumber);
    const init = c.scenario.init[s.name];
    if (init) {
      v.set('Homing_Offset', init['Homing_Offset']!);
      v.setRaw('Min_Position_Limit', init['Min_Position_Limit']!);
      v.setRaw('Max_Position_Limit', init['Max_Position_Limit']!);
      v.setRaw('Operating_Mode', init['Operating_Mode']!);
      v.setActual(init.actual, clock.now());
    }
    v.flash.set(v.mem.subarray(0, v.flash.length));
  }
  const plugin = createM1LitePlugin({
    layout: c.layout,
    clock: { now: () => clock.now(), sleep: (ms) => clock.sleep(ms) },
  });
  const transports: Record<string, FakeSerialTransport> = {};
  for (const b of layout.buses) {
    transports[b] = new FakeSerialTransport(buses[b]!);
    await transports[b].open({ baudRate: 1_000_000 });
  }
  const dev = (await plugin.connect({ transports })) as M1LiteArmDevice;
  const place = (pose: Pose) => {
    for (const [name, pos] of Object.entries(pose)) servo(name).setActual(pos, clock.now());
  };
  return { layout, phys, buses, servo, plugin, dev, place };
}

/** Quy trình calibrate của plugin theo kịch bản: giữa → lần lượt các tư thế ghi biên độ (một lần đọc mỗi tư thế). */
async function calibrate(r: Awaited<ReturnType<typeof rig>>, c: Case): Promise<LeRobotCalibration> {
  const proc = r.plugin.calibration;
  await proc.runStep(r.dev, 'prepare');
  r.place(c.scenario.center);
  await proc.runStep(r.dev, 'center');
  const poses = c.scenario.range;
  r.place(poses[0]!);
  let n = 0;
  await proc.runStep(r.dev, 'range', {
    onRange: () => {
      n++;
      if (n < poses.length) r.place(poses[n]!);
      else if (n === poses.length) void proc.stopRecording(r.dev);
    },
  });
  // mỗi tư thế được đọc đúng một lần (lần cuối là lần phát sau khi dừng)
  expect(n).toBe(poses.length + 1);
  return proc.finish(r.dev);
}

describe('ML.4 calibration faibot_m1_lite trùng LeRobot 0.6.1 từng bit', () => {
  it('ml4.compat.fixture: fixture sinh bằng LeRobot 0.6.1, đủ ba cấu hình, sts3095 trùng bảng plugin', () => {
    expect(fixture.format).toBe('faibotic-compat/m1lite-calib@1');
    expect(fixture.lerobot_version).toBe('0.6.1');
    expect(fixture.cases.map((c) => c.name)).toEqual(['single', 'paired', 'single-sts3250']);
    const sts3095 = M1_LITE_SERVO_MODELS['sts3095']!;
    expect([sts3095.modelNumber, sts3095.resolution]).toEqual([
      fixture.sts3095.model_number,
      fixture.sts3095.resolution,
    ]);
    const models = new Set(
      fixture.cases.flatMap((c) =>
        m1LitePhysicalServos(resolveM1LiteLayout(c.layout)).map((s) => s.model),
      ),
    );
    expect([...models].sort()).toEqual(['sts3095', 'sts3215', 'sts3250']);
  });

  for (const c of fixture.cases) {
    it(`ml4.compat.${c.name}: file calibration, giá trị ghi xuống servo, quy đổi độ/% ↔ bước, readState, sendAction trùng Python`, async () => {
      const r = await rig(c);
      const from = Object.fromEntries(
        Object.entries(r.buses).map(([b, v]) => [b, v.received.length]),
      );
      const cal = await calibrate(r, c);

      // 1. File calibration: trùng từng byte với `draccus.dump(..., indent=4)`.
      expect(v0_6_1.formatCalibrationJson(cal)).toBe(c.calibration_json);

      // 2. Chuỗi ghi xuống từng servo (Operating_Mode, Homing_Offset, Min/Max) và giá trị cuối; lift không bị chạm.
      const calServos = m1LiteCalibrationServos(r.layout);
      const writes: Record<string, [string, number][]> = Object.fromEntries(
        calServos.map((s) => [s.name, []]),
      );
      const liftWrites: [number, number][] = [];
      for (const [b, bus] of Object.entries(r.buses)) {
        for (const [id, addr, raw] of hostWrites(bus.received.slice(from[b]))) {
          const reg = CAL_REGS[addr];
          if (reg === undefined) continue;
          const s = r.phys.find((x) => x.bus === b && x.id === id);
          if (s?.role === 'lift') liftWrites.push([addr, raw]);
          else if (s) writes[s.name]!.push([reg, raw]);
        }
      }
      expect(writes).toEqual(c.writes);
      expect(liftWrites).toEqual([]);
      const registers = Object.fromEntries(
        calServos.map((s) => [
          s.name,
          Object.fromEntries(
            Object.values(CAL_REGS).map((reg) => [
              reg,
              r.servo(s.name).getRaw(reg as 'Homing_Offset'),
            ]),
          ),
        ]),
      );
      expect(registers).toEqual(c.registers);

      // 3. Quy đổi theo calibration vừa ghi và bảng độ phân giải của plugin (gồm sts3095).
      const norm = v0_6_1.createNormalizer({
        calibration: cal,
        motors: Object.fromEntries(
          calServos.map((s) => [
            s.name,
            {
              id: s.id,
              model: s.model,
              norm: s.role === 'wheel' ? 'range_m100_100' : m1LiteNormOf(s.joint!),
            },
          ]),
        ),
        resolution: M1_LITE_RESOLUTION,
      });
      const toUser = Object.fromEntries(
        Object.entries(c.normalize).map(([n, pairs]) => [
          n,
          pairs.map(([raw]) => [raw, norm.toUser(n, raw)]),
        ]),
      );
      expect(toUser).toEqual(c.normalize);
      const toRaw = Object.fromEntries(
        Object.entries(c.unnormalize).map(([n, pairs]) => [
          n,
          pairs.map(([u]) => [u, norm.toRaw(n, u)]),
        ]),
      );
      expect(toRaw).toEqual(c.unnormalize);

      // 4. Đường của thiết bị: readState và sendAction.
      r.place(c.scenario.state);
      // `c.state`: LeRobot `sync_read` có quy đổi cho từng servo tay (A và B). Khớp đơn: đúng giá trị A. Khớp ghép
      // đôi: plugin TS báo 0,5·(A + dấu·B) tính trên chính các số LeRobot đó (quy tắc gộp của plugin, không phải
      // của LeRobot).
      const expected: Record<string, number> = {};
      for (const s of r.phys.filter((x) => x.role === 'arm')) {
        const e = r.layout.arm[s.name]!;
        const b = c.state[`${s.name}_b`];
        expected[`${s.name}.pos`] = e.b
          ? 0.5 * (c.state[s.name]! + e.b.sign * b!)
          : c.state[s.name]!;
      }
      const state = await r.dev.readState();
      expect(Object.fromEntries(Object.keys(expected).map((k) => [k, state[k]]))).toEqual(expected);
      const mark = Object.fromEntries(
        Object.entries(r.buses).map(([b, v]) => [b, v.received.length]),
      );
      await r.dev.sendAction(c.scenario.action);
      expect(r.dev.lastClamped()).toEqual([]);
      const goals: Record<string, number> = {};
      for (const [b, bus] of Object.entries(r.buses)) {
        for (const [id, addr, raw] of hostWrites(bus.received.slice(mark[b]))) {
          if (addr !== GOAL_POSITION) continue;
          goals[r.phys.find((x) => x.bus === b && x.id === id)!.name] = raw;
        }
      }
      expect(goals).toEqual(c.goals);
    });
  }
});
