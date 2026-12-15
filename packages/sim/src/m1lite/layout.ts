// SPDX-License-Identifier: Apache-2.0
// File cấu hình servo `faibot-m1-lite-servos/1` phía robot ảo: kiểu dữ liệu, bộ đọc tối giản và bản sao hai mẫu
// `single`/`paired` của plugin `faibot_m1_lite` (@faibotic/hal). Gói sim không được nhập HAL (ranh giới gói), nên
// mẫu và bảng model chép lại ở đây; test của HAL so bản chép với bản gốc từng trường để hai bên không lệch.
// Robot ảo trạm bàn (docs/M1-LITE-lerobot.md mục 1.3): mô tả phần cứng không có `wheels`, `lift` (chỉ hai tay trên
// bus); file cấu hình của plugin vẫn là `single` cho cả hai chế độ.
// Bộ đọc ở đây chỉ kiểm đủ để dựng servo ảo (bus, ID, model, khớp, bánh, lift); kiểm đầy đủ là việc của plugin.

/** Model servo plugin chấp nhận và `Model_Number` (sts3095: số của fork lerobot_alohamini, chưa đọc trên servo thật). */
export const M1_LITE_SIM_MODEL_NUMBERS: Readonly<Record<string, number>> = Object.freeze({
  sts3215: 777,
  sts3250: 2825,
  sts3095: 2569,
});

/** Tên ba bánh theo LeKiwi, đúng thứ tự trong file cấu hình. */
export const M1_LITE_SIM_WHEELS = [
  'base_left_wheel',
  'base_back_wheel',
  'base_right_wheel',
] as const;

/** Tên servo lift. */
export const M1_LITE_SIM_LIFT = 'lift_axis';

/** 6 khớp mỗi tay (5+1). */
export const M1_LITE_SIM_ARM_JOINT_NAMES = [
  'shoulder_pan',
  'shoulder_lift',
  'elbow_flex',
  'wrist_flex',
  'wrist_roll',
  'gripper',
] as const;

/** 12 khớp tay theo thứ tự mục 1.2. */
export const M1_LITE_SIM_ARM_JOINTS: readonly string[] = (['left', 'right'] as const).flatMap((s) =>
  M1_LITE_SIM_ARM_JOINT_NAMES.map((j) => `arm_${s}_${j}`),
);

/** Một servo trong file cấu hình. */
export interface M1LiteSimServoRef {
  readonly bus: string;
  readonly id: number;
  readonly model: string;
}

/** Servo B của khớp ghép đôi. */
export interface M1LiteSimPairRef extends M1LiteSimServoRef {
  readonly sign: 1 | -1;
}

/** File cấu hình servo đã đọc (phần robot ảo cần). */
export interface M1LiteSimLayout {
  readonly name: string;
  readonly buses: readonly string[];
  readonly arm: Readonly<
    Record<string, { readonly a: M1LiteSimServoRef; readonly b?: M1LiteSimPairRef }>
  >;
  /** Rỗng khi là trạm bàn. */
  readonly wheels: Readonly<Record<string, M1LiteSimServoRef>>;
  /** `null` khi là trạm bàn. */
  readonly lift: M1LiteSimServoRef | null;
}

/** Vai trò của một servo vật lý. */
export type M1LiteSimRole = 'arm' | 'pair_b' | 'wheel' | 'lift';

/** Một servo vật lý của robot ảo. */
export interface M1LiteSimServo extends M1LiteSimServoRef {
  /** Tên như plugin: khớp (servo A), `<khớp>_b` (servo B), tên bánh, `lift_axis`. */
  readonly name: string;
  readonly role: M1LiteSimRole;
  /** Khớp tay của servo A, B; `null` cho bánh và lift. */
  readonly joint: string | null;
  /** Dấu của servo B so với A; 1 cho mọi servo khác. */
  readonly sign: 1 | -1;
}

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

function servoRef(v: unknown, where: string, buses: readonly string[]): M1LiteSimServoRef {
  if (!isObj(v)) throw new RangeError(`${where}: thiếu servo`);
  const { bus, id, model } = v;
  if (typeof bus !== 'string' || !buses.includes(bus))
    throw new RangeError(`${where}: bus lạ ${String(bus)}`);
  if (typeof id !== 'number' || !Number.isInteger(id) || id < 0 || id > 252)
    throw new RangeError(`${where}: ID ngoài 0–252`);
  if (typeof model !== 'string' || !(model in M1_LITE_SIM_MODEL_NUMBERS))
    throw new RangeError(`${where}: model lạ ${String(model)}`);
  return { bus, id, model };
}

/**
 * Đọc file cấu hình (JSON đã `parse`) đủ để dựng robot ảo. Sai thì `RangeError`; ID trùng trên một bus cũng từ
 * chối (bus ảo không dựng được hai servo cùng ID theo ý muốn).
 */
export function parseM1LiteSimLayout(raw: unknown): M1LiteSimLayout {
  if (!isObj(raw) || raw['format'] !== 'faibot-m1-lite-servos/1')
    throw new RangeError('không phải file faibot-m1-lite-servos/1');
  const buses = raw['buses'];
  if (!Array.isArray(buses) || buses.length === 0 || !buses.every((b) => typeof b === 'string'))
    throw new RangeError('buses phải là danh sách tên bus');
  const bl: string[] = buses;
  const armRaw = raw['arm'];
  if (!isObj(armRaw)) throw new RangeError('thiếu arm');
  const arm: Record<string, { a: M1LiteSimServoRef; b?: M1LiteSimPairRef }> = {};
  for (const j of M1_LITE_SIM_ARM_JOINTS) {
    const e = armRaw[j];
    if (!isObj(e)) throw new RangeError(`arm.${j}: thiếu khớp`);
    const a = servoRef(e['a'], `arm.${j}.a`, bl);
    if (e['b'] === undefined) {
      arm[j] = { a };
      continue;
    }
    const b = servoRef(e['b'], `arm.${j}.b`, bl);
    const sign = isObj(e['b']) ? e['b']['sign'] : undefined;
    if (sign !== 1 && sign !== -1) throw new RangeError(`arm.${j}.b.sign phải là 1 hoặc -1`);
    arm[j] = { a, b: { ...b, sign } };
  }
  const station = !('wheels' in raw) && !('lift' in raw);
  const wheels: Record<string, M1LiteSimServoRef> = {};
  if (!station) {
    const wheelsRaw = raw['wheels'];
    if (!isObj(wheelsRaw)) throw new RangeError('thiếu wheels');
    for (const w of M1_LITE_SIM_WHEELS) wheels[w] = servoRef(wheelsRaw[w], `wheels.${w}`, bl);
  }
  const layout: M1LiteSimLayout = {
    name: typeof raw['name'] === 'string' ? raw['name'] : 'custom',
    buses: bl,
    arm,
    wheels,
    lift: station ? null : servoRef(raw['lift'], 'lift', bl),
  };
  const seen = new Set<string>();
  for (const s of m1LiteSimServos(layout)) {
    const k = `${s.bus}/${s.id}`;
    if (seen.has(k)) throw new RangeError(`ID ${s.id} trùng trên bus ${s.bus}`);
    seen.add(k);
  }
  return layout;
}

/** Mọi servo vật lý theo thứ tự của plugin: 12 khớp tay (B ngay sau A), 3 bánh, lift. */
export function m1LiteSimServos(layout: M1LiteSimLayout): M1LiteSimServo[] {
  const out: M1LiteSimServo[] = [];
  for (const j of M1_LITE_SIM_ARM_JOINTS) {
    const e = layout.arm[j]!;
    out.push({ ...e.a, name: j, role: 'arm', joint: j, sign: 1 });
    if (e.b) {
      const { sign, ...ref } = e.b;
      out.push({ ...ref, name: `${j}_b`, role: 'pair_b', joint: j, sign });
    }
  }
  for (const w of M1_LITE_SIM_WHEELS) {
    const s = layout.wheels[w];
    if (s) out.push({ ...s, name: w, role: 'wheel', joint: null, sign: 1 });
  }
  if (layout.lift)
    out.push({ ...layout.lift, name: M1_LITE_SIM_LIFT, role: 'lift', joint: null, sign: 1 });
  return out;
}

const servo = (bus: string, id: number, model: string) => ({ bus, id, model });

function sample(paired: boolean, station = false): Record<string, unknown> {
  const arm: Record<string, unknown> = {};
  for (const side of ['left', 'right'] as const) {
    const ids = {
      shoulder_pan: 1,
      shoulder_lift: 2,
      elbow_flex: 3,
      wrist_flex: 4,
      wrist_roll: 6,
      gripper: 7,
    };
    for (const j of M1_LITE_SIM_ARM_JOINT_NAMES) {
      const model =
        j === 'shoulder_pan' || j === 'shoulder_lift' || j === 'elbow_flex' ? 'sts3095' : 'sts3215';
      const a = servo(side, ids[j], model);
      const bId = j === 'shoulder_lift' ? 12 : j === 'elbow_flex' ? 13 : null;
      arm[`arm_${side}_${j}`] =
        paired && bId !== null ? { a, b: { ...servo(side, bId, 'sts3095'), sign: -1 } } : { a };
    }
  }
  const head = {
    format: 'faibot-m1-lite-servos/1',
    name: station ? 'tram_ban' : paired ? 'paired' : 'single',
    hardwareVerified: false,
    buses: ['left', 'right'],
    arm,
  };
  if (station) return head;
  return {
    ...head,
    wheels: {
      base_left_wheel: servo('left', 8, 'sts3215'),
      base_back_wheel: servo('left', 9, 'sts3215'),
      base_right_wheel: servo('left', 10, 'sts3215'),
    },
    lift: servo('left', 11, 'sts3095'),
  };
}

/** Tên mẫu của robot ảo. */
export type M1LiteSimLayoutName = 'single' | 'paired' | 'tram_ban';

/**
 * Bản chép hai mẫu của plugin (bus, ID, model, dấu servo B; bỏ `note`, `pairMonitor` mà robot ảo không dùng),
 * `single` là mặc định của plugin; thêm `tram_ban`: robot vật lý trạm bàn (tay của `single`, không bánh, không lift),
 * không phải file của plugin. Test HAL `m1lite-sim.layout` so `single`, `paired` với `layouts/*.json`.
 */
export const M1_LITE_SIM_LAYOUT_SAMPLES: Readonly<Record<M1LiteSimLayoutName, unknown>> =
  Object.freeze({
    single: sample(false),
    paired: sample(true),
    tram_ban: sample(false, true),
  });
