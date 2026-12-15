// SPDX-License-Identifier: Apache-2.0
// File cấu hình servo M1 bản gọn: hai mẫu nạp được, mỗi đường lỗi bị từ chối có mã và câu tiếng Việt, hàm suy ra
// (ID theo bus, tên servo calibration, cặp), và 16 feature không đổi khi đổi tay đơn <-> ghép đôi.
import { v0_6_1 } from '@faibotic/lerobot-compat';
import { describe, expect, it } from 'vitest';
import {
  loadM1LiteLayout,
  M1_LITE_ARM_JOINTS,
  M1_LITE_DEFAULT_PAIR_MONITOR,
  M1_LITE_FEATURES,
  M1_LITE_LAYOUT_SAMPLES,
  M1_LITE_PAIR_MONITOR_MAX,
  M1_LITE_PAIR_MONITOR_MIN,
  M1_LITE_SERVO_MODELS,
  m1LiteBusIds,
  m1LiteCalibrationServos,
  m1LiteFeatureNames,
  m1LitePairs,
  m1LitePhysicalServos,
  M1LiteLayoutError,
  parseM1LiteLayout,
  resolveM1LiteLayout,
  M1_LITE_DEFAULT_LAYOUT_NAME,
  type LayoutIssueCode,
} from '../src/plugins/m1-lite/index.ts';
import {
  PAIR_FAULT_CYCLES,
  PAIR_LOAD_FLOOR_PERMILLE,
  PAIR_MAX_LOAD_DIFF_RATIO,
  PAIR_MAX_POS_DIFF_DEG,
} from '../src/plugins/m1/spec.ts';

type Obj = { [k: string]: unknown };

/** Đánh dấu xoá khoá trong `variant`. */
const DEL = Symbol('xoá');

/**
 * Bản sao sâu của một mẫu, sửa theo từng cặp [đường dẫn chấm, giá trị]; giá trị `DEL` xoá khoá. Không sửa mẫu gốc.
 */
function variant(
  name: 'single' | 'paired',
  ...edits: readonly (readonly [string, unknown])[]
): Obj {
  const raw = structuredClone(M1_LITE_LAYOUT_SAMPLES[name]) as Obj;
  for (const [path, v] of edits) {
    const keys = path.split('.');
    let o = raw;
    for (const k of keys.slice(0, -1)) o = o[k] as Obj;
    const last = keys[keys.length - 1]!;
    if (v === DEL) delete o[last];
    else o[last] = v;
  }
  return raw;
}

/** Nạp `raw`, khẳng định bị từ chối, trả các mã lỗi; mọi lỗi có đường dẫn và câu tiếng Việt khác rỗng. */
function codes(raw: unknown): LayoutIssueCode[] {
  const r = parseM1LiteLayout(raw);
  expect(r.ok).toBe(false);
  if (r.ok) return [];
  for (const i of r.issues) {
    expect(typeof i.path).toBe('string');
    expect(i.message.length).toBeGreaterThan(10);
  }
  expect(() => loadM1LiteLayout(raw)).toThrow(M1LiteLayoutError);
  return r.issues.map((i) => i.code);
}

function issueAt(raw: unknown, code: LayoutIssueCode): { path: string; message: string } {
  const r = parseM1LiteLayout(raw);
  if (r.ok) throw new Error('nạp được, không như mong đợi');
  const i = r.issues.find((x) => x.code === code);
  if (!i) throw new Error(`không có lỗi ${code}: ${JSON.stringify(r.issues)}`);
  return i;
}

describe('M1 lite: bảng model và hằng', () => {
  it('sts3215, sts3250 trùng độ phân giải LeRobot 0.6.1; sts3095 chỉ nằm trong bảng plugin', () => {
    for (const m of ['sts3215', 'sts3250']) {
      expect(M1_LITE_SERVO_MODELS[m]!.resolution).toBe(v0_6_1.FEETECH_MODEL_RESOLUTION[m]);
      expect(M1_LITE_SERVO_MODELS[m]!.inLeRobot).toBe(true);
    }
    expect(M1_LITE_SERVO_MODELS['sts3215']!.modelNumber).toBe(777);
    expect(M1_LITE_SERVO_MODELS['sts3250']!.modelNumber).toBe(2825);
    expect(M1_LITE_SERVO_MODELS['sts3095']).toEqual({
      modelNumber: 2569,
      resolution: 4096,
      inLeRobot: false,
    });
    expect(v0_6_1.FEETECH_MODEL_RESOLUTION['sts3095']).toBeUndefined();
  });

  it('ngưỡng cặp mặc định trùng plugin faibot_m1 cũ (SDK) và nằm dưới trần', () => {
    expect(M1_LITE_DEFAULT_PAIR_MONITOR).toEqual({
      maxPosDiffDeg: PAIR_MAX_POS_DIFF_DEG,
      faultCycles: PAIR_FAULT_CYCLES,
      maxLoadDiffRatio: PAIR_MAX_LOAD_DIFF_RATIO,
      loadFloorPermille: PAIR_LOAD_FLOOR_PERMILLE,
    });
    for (const [k, v] of Object.entries(M1_LITE_DEFAULT_PAIR_MONITOR)) {
      expect(v).toBeLessThanOrEqual(
        M1_LITE_PAIR_MONITOR_MAX[k as keyof typeof M1_LITE_PAIR_MONITOR_MAX],
      );
    }
  });

  it('16 feature đúng tên, đúng thứ tự mục 1.2', () => {
    const side = (s: string): string[] =>
      ['shoulder_pan', 'shoulder_lift', 'elbow_flex', 'wrist_flex', 'wrist_roll', 'gripper'].map(
        (j) => `arm_${s}_${j}.pos`,
      );
    expect(M1_LITE_FEATURES).toEqual([
      ...side('left'),
      ...side('right'),
      'x.vel',
      'y.vel',
      'theta.vel',
      'lift_axis.height_mm',
    ]);
    expect(M1_LITE_ARM_JOINTS).toHaveLength(12);
  });
});

describe('M1 lite: hai mẫu', () => {
  it('single nạp được: AM-ARM200 nguyên, bus và ID theo AlohaMini, chưa xác minh', () => {
    const l = loadM1LiteLayout(M1_LITE_LAYOUT_SAMPLES.single);
    expect(l.name).toBe('single');
    expect(l.hardwareVerified).toBe(false);
    expect(l.note).toMatch(/CHƯA XÁC MINH/);
    expect(l.buses).toEqual(['left', 'right']);
    expect(m1LitePairs(l)).toEqual([]);
    expect(l.pairMonitor).toEqual(M1_LITE_DEFAULT_PAIR_MONITOR);
    expect(m1LiteBusIds(l)).toEqual({
      left: [1, 2, 3, 4, 6, 7, 8, 9, 10, 11],
      right: [1, 2, 3, 4, 6, 7],
    });
    const models = Object.fromEntries(m1LitePhysicalServos(l).map((s) => [s.name, s.model]));
    for (const side of ['left', 'right']) {
      for (const j of ['shoulder_pan', 'shoulder_lift', 'elbow_flex']) {
        expect(models[`arm_${side}_${j}`]).toBe('sts3095');
      }
      for (const j of ['wrist_flex', 'wrist_roll', 'gripper']) {
        expect(models[`arm_${side}_${j}`]).toBe('sts3215');
      }
    }
    expect(models['lift_axis']).toBe('sts3095');
  });

  it('paired nạp được: servo B ở vai nâng và khuỷu mỗi tay, cùng bus, sign -1', () => {
    const l = loadM1LiteLayout(M1_LITE_LAYOUT_SAMPLES.paired);
    expect(l.name).toBe('paired');
    expect(l.hardwareVerified).toBe(false);
    expect(l.note).toMatch(/CHƯA XÁC MINH/);
    expect(l.pairMonitor).toEqual(M1_LITE_DEFAULT_PAIR_MONITOR);
    expect(m1LitePairs(l)).toEqual(
      ['left', 'right'].flatMap((side) => [
        {
          joint: `arm_${side}_shoulder_lift`,
          bus: side,
          model: 'sts3095',
          a: { name: `arm_${side}_shoulder_lift`, id: 2 },
          b: { name: `arm_${side}_shoulder_lift_b`, id: 12 },
          sign: -1,
        },
        {
          joint: `arm_${side}_elbow_flex`,
          bus: side,
          model: 'sts3095',
          a: { name: `arm_${side}_elbow_flex`, id: 3 },
          b: { name: `arm_${side}_elbow_flex_b`, id: 13 },
          sign: -1,
        },
      ]),
    );
    expect(m1LiteBusIds(l)).toEqual({
      left: [1, 2, 3, 4, 6, 7, 8, 9, 10, 11, 12, 13],
      right: [1, 2, 3, 4, 6, 7, 12, 13],
    });
  });

  it('tên servo calibration: một mục mỗi servo vật lý trừ lift, servo B là <khớp>_b ngay sau A', () => {
    const single = m1LiteCalibrationServos(loadM1LiteLayout(M1_LITE_LAYOUT_SAMPLES.single));
    const paired = m1LiteCalibrationServos(loadM1LiteLayout(M1_LITE_LAYOUT_SAMPLES.paired));
    const wheels = ['base_left_wheel', 'base_back_wheel', 'base_right_wheel'];
    expect(single.map((s) => s.name)).toEqual([...M1_LITE_ARM_JOINTS, ...wheels]);
    expect(paired.map((s) => s.name)).toEqual([
      ...M1_LITE_ARM_JOINTS.flatMap((j) =>
        /_(shoulder_lift|elbow_flex)$/.test(j) ? [j, `${j}_b`] : [j],
      ),
      ...wheels,
    ]);
    expect(paired.filter((s) => s.role === 'pair_b')).toHaveLength(4);
    expect(single.some((s) => s.role === 'lift')).toBe(false);
    // Số servo vật lý: 12 + 3 + 1 và 16 + 3 + 1.
    expect(m1LitePhysicalServos(loadM1LiteLayout(M1_LITE_LAYOUT_SAMPLES.single))).toHaveLength(16);
    expect(m1LitePhysicalServos(loadM1LiteLayout(M1_LITE_LAYOUT_SAMPLES.paired))).toHaveLength(20);
  });

  it('đổi single <-> paired không đổi tên feature, tên khớp, số chiều', () => {
    const s = loadM1LiteLayout(M1_LITE_LAYOUT_SAMPLES.single);
    const p = loadM1LiteLayout(M1_LITE_LAYOUT_SAMPLES.paired);
    expect(m1LiteFeatureNames(s)).toEqual(m1LiteFeatureNames(p));
    expect(m1LiteFeatureNames(p)).toEqual(M1_LITE_FEATURES);
    expect(m1LiteFeatureNames(p)).toHaveLength(16);
    expect(Object.keys(s.arm)).toEqual(Object.keys(p.arm));
    expect(Object.keys(p.arm)).toEqual([...M1_LITE_ARM_JOINTS]);
    // Servo A của mọi khớp giữ nguyên bus và ID: ghép đôi chỉ thêm servo B.
    for (const j of M1_LITE_ARM_JOINTS) expect(p.arm[j]!.a).toEqual(s.arm[j]!.a);
    // Tên servo B không lọt vào feature.
    expect(m1LiteFeatureNames(p).some((f) => f.includes('_b.'))).toBe(false);
  });

  it('không chỉ định file thì nạp mẫu single (servo đơn, mặc định); paired không phải mặc định', () => {
    expect(M1_LITE_DEFAULT_LAYOUT_NAME).toBe('single');
    const d = resolveM1LiteLayout();
    expect(d).toEqual(loadM1LiteLayout(M1_LITE_LAYOUT_SAMPLES.single));
    expect(m1LitePairs(d)).toEqual([]);
    expect(d.note).toMatch(/mặc định/);
    const p = resolveM1LiteLayout(M1_LITE_LAYOUT_SAMPLES.paired);
    expect(m1LitePairs(p)).toHaveLength(4);
    expect(p.note).toMatch(/KHÔNG phải cấu hình bán/);
    // File chỉ định mà sai thì ném, không rơi về mặc định.
    expect(() => resolveM1LiteLayout(null)).toThrow(M1LiteLayoutError);
    expect(() => resolveM1LiteLayout(variant('single', ['lift.model', 'x']))).toThrow(
      M1LiteLayoutError,
    );
  });

  it('bố trí khác (3 bus: đế và lift trên bus riêng) chỉ là sửa file, feature vẫn vậy', () => {
    const l = loadM1LiteLayout(
      variant(
        'single',
        ['buses', ['left', 'right', 'base']],
        ['wheels.base_left_wheel.bus', 'base'],
        ['wheels.base_back_wheel.bus', 'base'],
        ['wheels.base_right_wheel.bus', 'base'],
        ['lift.bus', 'base'],
      ),
    );
    expect(m1LiteBusIds(l)).toEqual({
      left: [1, 2, 3, 4, 6, 7],
      right: [1, 2, 3, 4, 6, 7],
      base: [8, 9, 10, 11],
    });
    expect(m1LiteFeatureNames(l)).toEqual(M1_LITE_FEATURES);
  });

  it('pairMonitor ghi một phần thì phần còn lại lấy mặc định', () => {
    const raw = variant('paired', ['pairMonitor', { maxPosDiffDeg: 2.5 }]);
    expect(loadM1LiteLayout(raw).pairMonitor).toEqual({
      ...M1_LITE_DEFAULT_PAIR_MONITOR,
      maxPosDiffDeg: 2.5,
    });
  });
});

describe('M1 lite: file sai bị từ chối (fail closed)', () => {
  it('không phải object, sai format, thiếu trường, khoá lạ', () => {
    expect(codes(null)).toEqual(['layout.not_object']);
    expect(codes([])).toEqual(['layout.not_object']);
    expect(codes(variant('single', ['format', 'faibot-m1-lite-servos/2']))).toEqual([
      'layout.format',
    ]);
    expect(codes(variant('single', ['lift', DEL]))).toEqual(['layout.missing_field']);
    expect(codes(variant('single', ['pairMonitr', {}]))).toEqual(['layout.unknown_key']);
    const k2 = variant('single', ['arm.arm_left_gripper.a.speed', 1]);
    expect(codes(k2)).toEqual(['layout.unknown_key']);
    expect(issueAt(k2, 'layout.unknown_key').path).toBe('arm.arm_left_gripper.a.speed');
    expect(codes(variant('single', ['hardwareVerified', 'no']))).toEqual(['layout.bad_type']);
    expect(codes(variant('single', ['arm.arm_left_gripper', 7]))).toEqual(['layout.bad_type']);
  });

  it('ID trùng trên cùng bus (giữa tay, servo B, bánh, lift); trùng ID khác bus thì được', () => {
    const a = variant('single', ['arm.arm_left_wrist_roll.a.id', 4]);
    expect(codes(a)).toEqual(['layout.duplicate_id']);
    expect(issueAt(a, 'layout.duplicate_id').message).toMatch(
      /ID 4 trên bus "left" bị trùng: "arm\.arm_left_wrist_flex\.a" và "arm\.arm_left_wrist_roll\.a"/,
    );
    // Servo B trùng lift.
    expect(codes(variant('paired', ['arm.arm_left_elbow_flex.b.id', 11]))).toEqual([
      'layout.duplicate_id',
    ]);
    // Servo B trùng servo A của chính khớp đó.
    expect(codes(variant('paired', ['arm.arm_right_shoulder_lift.b.id', 2]))).toEqual([
      'layout.duplicate_id',
    ]);
    expect(codes(variant('single', ['wheels.base_back_wheel.id', 8]))).toEqual([
      'layout.duplicate_id',
    ]);
    // Hai tay cùng ID trên hai bus khác nhau là hợp lệ (mẫu single đã như vậy).
    expect(parseM1LiteLayout(variant('single')).ok).toBe(true);
  });

  it('ID ngoài 0–252 hoặc không nguyên', () => {
    for (const id of [-1, -0, 253, 254, 1.5, '3', null]) {
      expect(codes(variant('single', ['arm.arm_right_gripper.a.id', id]))).toEqual([
        'layout.bad_id',
      ]);
    }
  });

  it('model không có trong bảng (kể cả viết hoa, model LeRobot không dùng cho tay)', () => {
    for (const model of ['sts3032', 'STS3215', 'sts_series', 'scs0009', 3215]) {
      expect(codes(variant('single', ['arm.arm_left_wrist_flex.a.model', model]))).toEqual([
        'layout.unknown_model',
      ]);
    }
    const w = variant('single', ['lift.model', 'sts3096']);
    expect(issueAt(w, 'layout.unknown_model').message).toMatch(
      /chỉ nhận sts3215, sts3250, sts3095/,
    );
  });

  it('thiếu hoặc thừa khớp so với 12 khớp tay; thiếu hoặc thừa bánh', () => {
    const m = variant('single', ['arm.arm_right_wrist_roll', DEL]);
    expect(codes(m)).toEqual(['layout.missing_joint']);
    expect(issueAt(m, 'layout.missing_joint').path).toBe('arm.arm_right_wrist_roll');
    const yaw = { a: { bus: 'left', id: 5, model: 'sts3215' } };
    expect(codes(variant('single', ['arm.arm_left_wrist_yaw', yaw]))).toEqual([
      'layout.extra_joint',
    ]);
    // Tên khớp kiểu M1 cũ thay cho tên mới: vừa thừa vừa thiếu.
    const pan = { a: { bus: 'left', id: 1, model: 'sts3095' } };
    const old = variant('single', ['arm.left_pan', pan], ['arm.arm_left_shoulder_pan', DEL]);
    expect(codes(old).sort()).toEqual(['layout.extra_joint', 'layout.missing_joint']);
    expect(codes(variant('single', ['wheels.base_back_wheel', DEL]))).toEqual([
      'layout.missing_joint',
    ]);
    const front = { bus: 'left', id: 20, model: 'sts3215' };
    expect(codes(variant('single', ['wheels.base_front_wheel', front]))).toEqual([
      'layout.extra_joint',
    ]);
  });

  it('servo B ở khớp không cho ghép', () => {
    const models: Record<string, string> = {
      shoulder_pan: 'sts3095',
      wrist_flex: 'sts3215',
      wrist_roll: 'sts3215',
      gripper: 'sts3215',
    };
    for (const [j, model] of Object.entries(models)) {
      const b = { bus: 'left', id: 30, model, sign: -1 };
      expect(codes(variant('single', [`arm.arm_left_${j}.b`, b]))).toEqual([
        'layout.pair_not_allowed',
      ]);
    }
  });

  it('servo B khác bus hoặc khác model với A, dấu khác ±1', () => {
    const bus = variant(
      'paired',
      ['arm.arm_left_shoulder_lift.b.bus', 'right'],
      ['arm.arm_left_shoulder_lift.b.id', 22],
    );
    expect(codes(bus)).toEqual(['layout.pair_bus_mismatch']);
    expect(codes(variant('paired', ['arm.arm_right_elbow_flex.b.model', 'sts3215']))).toEqual([
      'layout.pair_model_mismatch',
    ]);
    for (const sign of [0, 2, -0.5, '-1', null]) {
      expect(codes(variant('paired', ['arm.arm_right_elbow_flex.b.sign', sign]))).toEqual([
        'layout.bad_sign',
      ]);
    }
    expect(codes(variant('paired', ['arm.arm_right_elbow_flex.b.sign', DEL]))).toEqual([
      'layout.missing_field',
    ]);
  });

  it('ngưỡng cặp không hữu hạn, âm, bằng 0, vượt trần, faultCycles không nguyên', () => {
    const bad: [string, unknown][] = [
      ['maxPosDiffDeg', Number.NaN],
      ['maxPosDiffDeg', Number.POSITIVE_INFINITY],
      ['maxPosDiffDeg', -3],
      ['maxPosDiffDeg', 0],
      ['maxPosDiffDeg', 45],
      ['faultCycles', 2.5],
      ['faultCycles', 0],
      ['faultCycles', 1000],
      ['maxLoadDiffRatio', -0.2],
      ['maxLoadDiffRatio', 1.5],
      ['loadFloorPermille', 0],
      ['loadFloorPermille', -100],
      ['loadFloorPermille', '100'],
    ];
    for (const [k, v] of bad) {
      expect(codes(variant('paired', [`pairMonitor.${k}`, v])), `${k}=${String(v)}`).toEqual([
        'layout.bad_threshold',
      ]);
    }
    expect(codes(variant('paired', ['pairMonitor', []]))).toEqual(['layout.bad_type']);
  });

  it('ngưỡng cặp dưới sàn bị từ chối (giám sát dừng vì nhiễu); đúng sàn và đúng trần thì nhận', () => {
    const below: [string, number][] = [
      ['maxPosDiffDeg', 0.49],
      ['maxPosDiffDeg', 1e-9],
      ['maxLoadDiffRatio', 0.04],
      ['loadFloorPermille', 9],
      ['loadFloorPermille', 1e-9],
    ];
    for (const [k, v] of below) {
      expect(codes(variant('paired', [`pairMonitor.${k}`, v])), `${k}=${v}`).toEqual([
        'layout.bad_threshold',
      ]);
    }
    for (const lim of [M1_LITE_PAIR_MONITOR_MIN, M1_LITE_PAIR_MONITOR_MAX]) {
      const l = loadM1LiteLayout(variant('paired', ['pairMonitor', { ...lim }]));
      expect(l.pairMonitor).toEqual(lim);
    }
    for (const k of Object.keys(
      M1_LITE_PAIR_MONITOR_MIN,
    ) as (keyof typeof M1_LITE_PAIR_MONITOR_MIN)[]) {
      expect(M1_LITE_PAIR_MONITOR_MIN[k]).toBeGreaterThan(0);
      expect(M1_LITE_PAIR_MONITOR_MIN[k]).toBeLessThanOrEqual(M1_LITE_DEFAULT_PAIR_MONITOR[k]);
    }
    expect(Object.isFrozen(M1_LITE_PAIR_MONITOR_MIN)).toBe(true);
  });

  it('bus không khai, bus khai mà không dùng, không có bus, tên bus sai hoặc trùng', () => {
    const u = variant('single', ['lift.bus', 'lift']);
    expect(codes(u)).toEqual(['layout.unknown_bus']);
    expect(issueAt(u, 'layout.unknown_bus').message).toMatch(/bus "lift"/);
    expect(codes(variant('single', ['buses', ['left', 'right', 'spare']]))).toEqual([
      'layout.unused_bus',
    ]);
    expect(codes(variant('single', ['buses', []]))).toContain('layout.no_bus');
    expect(codes(variant('single', ['buses', ['left', 'Right']]))).toContain('layout.bad_bus_name');
    expect(codes(variant('single', ['buses', ['left', 'right', 'left']]))).toEqual([
      'layout.duplicate_bus',
    ]);
  });

  it('gom mọi lỗi một lần, lỗi ném ra liệt kê đủ', () => {
    const r = variant(
      'paired',
      ['arm.arm_left_wrist_roll.a.id', 4],
      ['lift.model', 'x'],
      ['pairMonitor.faultCycles', -1],
    );
    expect(codes(r).sort()).toEqual([
      'layout.bad_threshold',
      'layout.duplicate_id',
      'layout.unknown_model',
    ]);
    let err: unknown;
    try {
      loadM1LiteLayout(r);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(M1LiteLayoutError);
    expect((err as M1LiteLayoutError).issues).toHaveLength(3);
    expect((err as Error).message).toMatch(/3 lỗi/);
  });

  it('nạp không sửa đầu vào và kết quả không giữ tham chiếu tới đầu vào', () => {
    const raw = variant('paired');
    const copy = structuredClone(raw);
    const l = loadM1LiteLayout(raw);
    expect(raw).toEqual(copy);
    ((raw['arm'] as Obj)['arm_left_gripper'] as { a: { id: number } }).a.id = 99;
    expect(l.arm['arm_left_gripper']!.a.id).toBe(7);
  });
});

describe('M1 lite: tên thừa kế từ Object.prototype và hằng mặc định', () => {
  it('model là tên thuộc Object.prototype bị từ chối ở tay, bánh, lift', () => {
    for (const model of ['toString', '__proto__', 'constructor', 'hasOwnProperty']) {
      for (const path of [
        'lift.model',
        'wheels.base_left_wheel.model',
        'arm.arm_left_gripper.a.model',
      ]) {
        expect(parseM1LiteLayout(variant('single', [path, model])).ok).toBe(false);
      }
    }
  });

  it('sửa ngưỡng của layout đã nạp không đổi hằng mặc định', () => {
    const l = resolveM1LiteLayout();
    expect(() => {
      (l.pairMonitor as { faultCycles: number }).faultCycles = 999;
    }).not.toThrow();
    expect(M1_LITE_DEFAULT_PAIR_MONITOR.faultCycles).toBe(PAIR_FAULT_CYCLES);
    expect(resolveM1LiteLayout().pairMonitor.faultCycles).toBe(PAIR_FAULT_CYCLES);
    expect(Object.isFrozen(M1_LITE_DEFAULT_PAIR_MONITOR)).toBe(true);
    expect(Object.isFrozen(M1_LITE_PAIR_MONITOR_MAX)).toBe(true);
    expect(Object.isFrozen(M1_LITE_SERVO_MODELS)).toBe(true);
    expect(Object.isFrozen(M1_LITE_SERVO_MODELS['sts3095'])).toBe(true);
  });
});
