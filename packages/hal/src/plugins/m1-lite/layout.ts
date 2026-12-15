// SPDX-License-Identifier: Apache-2.0
// File cấu hình servo của Faibot M1 v0.5 bản gọn (`faibot-m1-lite-servos/1`): bus, ID, model từng servo; mỗi khớp tay
// một hoặc hai servo (servo B ghép đôi, có dấu so với A); 3 bánh; lift; ngưỡng giám sát cặp. Đổi giữa tay đơn và tay
// ghép đôi chỉ sửa file này: tên khớp, 16 feature dataset, hợp đồng và teleop không phụ thuộc nó.
//
// Định dạng là JSON có trường `format`, không phải TS: SDK Python của robot đọc được cùng một file, người lắp ráp sửa
// file mà không cần biên dịch, và vì file đến từ ngoài nên đằng nào cũng phải kiểm lúc chạy (kiểu TS không bảo vệ gì).
// Bộ nạp ở đây là chỗ kiểm duy nhất, fail closed: khoá lạ, thiếu, sai kiểu đều là lỗi; gom mọi lỗi rồi trả một lần.
//
// Chế độ robot (mục 1.3) không đổi file: cả hai chế độ đọc cùng một file (một bộ calibration tay, bộ kiểm TS và Python
// giữ trùng mã lỗi). Ở trạm bàn plugin chỉ dùng phần `arm` (`m1LiteArmOnly`); ID bánh và lift trong file chỉ để PING
// dò lệch chế độ lúc kết nối.
import type { M1LiteMode } from './mode.ts';

/** Chuỗi an toàn để đưa vào câu lỗi: không ném với bigint, vòng hay object có `toString` hỏng. */
function show(v: unknown): string {
  try {
    return JSON.stringify(v, (_k, x: unknown) => (typeof x === 'bigint' ? `${x}n` : x)) ?? typeof v;
  } catch {
    return typeof v;
  }
}

/** Giá trị `format` của file. Đổi cấu trúc thì tăng số. */
export const M1_LITE_LAYOUT_FORMAT = 'faibot-m1-lite-servos/1';

/** Hai bên tay, theo thứ tự feature. */
export const M1_LITE_SIDES = ['left', 'right'] as const;

/** Khớp mỗi tay (5+1), theo thứ tự feature (docs/M1-LITE-lerobot.md mục 1.2). */
export const M1_LITE_ARM_JOINT_NAMES = [
  'shoulder_pan',
  'shoulder_lift',
  'elbow_flex',
  'wrist_flex',
  'wrist_roll',
  'gripper',
] as const;

/** 12 khớp tay: `arm_left_<khớp>` rồi `arm_right_<khớp>`. Cũng là tên servo A trong file calibration LeRobot. */
export const M1_LITE_ARM_JOINTS: readonly string[] = M1_LITE_SIDES.flatMap((s) =>
  M1_LITE_ARM_JOINT_NAMES.map((j) => `arm_${s}_${j}`),
);

/**
 * 16 feature của `action` và `observation.state` (mục 1.2), không phụ thuộc file cấu hình servo: 12 khớp tay theo độ
 * (kẹp theo %), 3 vận tốc đế kiểu LeKiwi, độ cao lift kiểu AlohaMini2.
 */
export const M1_LITE_FEATURES: readonly string[] = [
  ...M1_LITE_ARM_JOINTS.map((j) => `${j}.pos`),
  'x.vel',
  'y.vel',
  'theta.vel',
  'lift_axis.height_mm',
];

/** 12 feature của chế độ trạm bàn: đúng 12 khoá tay đầu của `M1_LITE_FEATURES`, cùng thứ tự. */
export const M1_LITE_TRAM_BAN_FEATURES: readonly string[] = M1_LITE_ARM_JOINTS.map(
  (j) => `${j}.pos`,
);

/** Feature `action`/`observation.state` theo chế độ: `tram_ban` 12, `di_dong` 16. */
export function m1LiteFeaturesOf(mode: M1LiteMode): readonly string[] {
  return mode === 'tram_ban' ? M1_LITE_TRAM_BAN_FEATURES : M1_LITE_FEATURES;
}

/**
 * Khớp được phép ghép đôi: chỉ vai nâng và khuỷu, hai khớp chịu mô-men trọng lực lớn nhất (như M1 cũ). Pan quay
 * quanh trục đứng nên gần như không chịu trọng lực; cổ tay và kẹp không có chỗ cho servo thứ hai.
 */
export const M1_LITE_PAIRABLE_JOINTS: readonly string[] = ['shoulder_lift', 'elbow_flex'];

/** Tên ba bánh, trùng tên motor đế của LeKiwi trong LeRobot 0.6.1 (để mục bánh trong file calibration trùng). */
export const M1_LITE_WHEELS = ['base_left_wheel', 'base_back_wheel', 'base_right_wheel'] as const;

/** Hậu tố tên servo B của một khớp ghép đôi trong file calibration LeRobot. */
export const M1_LITE_PAIR_B_SUFFIX = '_b';

/** Thông tin một model servo plugin chấp nhận. */
export interface ServoModelInfo {
  /** Giá trị thanh ghi `Model_Number`. */
  readonly modelNumber: number;
  /** Số bước mỗi vòng. */
  readonly resolution: number;
  /** `true` khi số lấy từ bảng LeRobot 0.6.1; `false` khi chỉ có nguồn phụ, chưa đọc trên servo thật. */
  readonly inLeRobot: boolean;
}

/**
 * Model servo plugin chấp nhận. `sts3215`, `sts3250`: `MODEL_NUMBER_TABLE` và `MODEL_RESOLUTION` của LeRobot 0.6.1
 * (`motors/feetech/tables.py`; test đối chiếu độ phân giải với `v0_6_1/tables.ts`). `sts3095`: không có trong
 * LeRobot 0.6.1, số 2569 lấy từ fork lerobot_alohamini `d78dd5c` (`motors/feetech/tables.py`), **chưa đọc trên servo
 * thật** (câu R-7). Cố ý không thêm vào `v0_6_1/tables.ts`, vì bảng đó phải trùng LeRobot.
 */
export const M1_LITE_SERVO_MODELS: Readonly<Record<string, ServoModelInfo>> = Object.freeze({
  sts3215: Object.freeze({ modelNumber: 777, resolution: 4096, inLeRobot: true }),
  sts3250: Object.freeze({ modelNumber: 2825, resolution: 4096, inLeRobot: true }),
  sts3095: Object.freeze({ modelNumber: 2569, resolution: 4096, inLeRobot: false }),
});

/** Ngưỡng giám sát cặp ghép đôi (cùng nghĩa với plugin `faibot_m1` cũ). */
export interface PairMonitorConfig {
  /** Lệch vị trí tối đa giữa A và B (đổi về khung khớp), độ. */
  readonly maxPosDiffDeg: number;
  /** Số lần đọc liên tiếp vượt ngưỡng (lệch hoặc chênh tải) thì tắt torque cả cặp. */
  readonly faultCycles: number;
  /** Chênh tải tối đa `|L_a − L_b| / max(0,5·(|L_a| + |L_b|), sàn)`. */
  readonly maxLoadDiffRatio: number;
  /** Sàn mẫu số của chênh tải, ‰ `Present_Load`. */
  readonly loadFloorPermille: number;
}

/**
 * Mặc định theo SDK Python M1 (`spec.py` PAIR_MAX_POS_DIFF_DEG, PAIR_FAULT_CYCLES, PAIR_MAX_LOAD_DIFF; sàn 10 % định
 * mức của `feetech.py` `_check_pairs`), trùng hằng của plugin `faibot_m1` cũ. Là giả định của SDK, chưa đo.
 */
export const M1_LITE_DEFAULT_PAIR_MONITOR: Readonly<PairMonitorConfig> = Object.freeze({
  maxPosDiffDeg: 3,
  faultCycles: 3,
  maxLoadDiffRatio: 0.2,
  loadFloorPermille: 100,
});

/**
 * Trần của từng ngưỡng: vượt trần thì giám sát gần như tắt, nên file bị từ chối thay vì chạy với giám sát vô hiệu.
 * 10° gấp hơn 3 lần mặc định; 30 chu kỳ là 1 s ở 30 Hz; tỉ lệ chênh tải theo công thức trên không vượt 2, trần 1;
 * sàn tải 1000 ‰ là định mức.
 */
export const M1_LITE_PAIR_MONITOR_MAX: Readonly<PairMonitorConfig> = Object.freeze({
  maxPosDiffDeg: 10,
  faultCycles: 30,
  maxLoadDiffRatio: 1,
  loadFloorPermille: 1000,
});

/**
 * Sàn của từng ngưỡng: dưới sàn thì giám sát dừng cặp vì nhiễu chứ không vì lỗi thật, người dùng sẽ tìm cách tắt nó.
 * 0,5° là khoảng 6 bước encoder 4096 bước/vòng, cỡ độ rơ bánh răng của servo bus; chênh tải 5 % nằm trong nhiễu đọc
 * `Present_Load` của hai servo cùng model; sàn tải 10 ‰ (1 % định mức) để mẫu số không về gần 0 khi tay đứng yên
 * không tải (tỉ lệ nổ vì chia cho số nhỏ); `faultCycles` tối thiểu 1 (dừng ngay ở lần đọc xấu đầu tiên). Số là ước
 * lượng theo độ phân giải, chưa đo trên cặp servo thật.
 */
export const M1_LITE_PAIR_MONITOR_MIN: Readonly<PairMonitorConfig> = Object.freeze({
  maxPosDiffDeg: 0.5,
  faultCycles: 1,
  maxLoadDiffRatio: 0.05,
  loadFloorPermille: 10,
});

/** ID servo hợp lệ trên bus (driver từ chối ngoài 0–252; 253, 254 dành riêng, 254 là quảng bá). */
export const SERVO_ID_MAX = 252;

/** Một servo trên bus. */
export interface ServoRef {
  readonly bus: string;
  readonly id: number;
  readonly model: string;
}

/** Servo B của khớp ghép đôi: cùng bus, cùng model với A; `sign` là chiều quay so với A. */
export interface PairServoRef extends ServoRef {
  readonly sign: 1 | -1;
}

/** Servo của một khớp tay. */
export interface ArmJointServos {
  readonly a: ServoRef;
  readonly b?: PairServoRef;
}

/** File cấu hình servo đã kiểm. */
export interface M1LiteLayout {
  readonly format: typeof M1_LITE_LAYOUT_FORMAT;
  /** `di_dong`: mọi servo trong file; `tram_ban`: khung nhìn chỉ có tay (`m1LiteArmOnly`). Không ghi trong file. */
  readonly mode: M1LiteMode;
  /** Tên cấu hình, ví dụ `single`, `paired`. */
  readonly name: string;
  /** `false` tới khi bus, ID, model, dấu servo B được đối chiếu trên robot thật. */
  readonly hardwareVerified: boolean;
  readonly note?: string;
  /** Tên bus, theo thứ tự khai. */
  readonly buses: readonly string[];
  /** Đủ 12 khớp `M1_LITE_ARM_JOINTS`. */
  readonly arm: Readonly<Record<string, ArmJointServos>>;
  /** Đủ 3 bánh `M1_LITE_WHEELS`; khung nhìn trạm bàn: rỗng. */
  readonly wheels: Readonly<Record<string, ServoRef>>;
  /** Servo lift; khung nhìn trạm bàn: `null`. */
  readonly lift: ServoRef | null;
  /** Ngưỡng cặp; file không ghi thì lấy `M1_LITE_DEFAULT_PAIR_MONITOR`. */
  readonly pairMonitor: PairMonitorConfig;
}

/** Mã lỗi của bộ kiểm. */
export type LayoutIssueCode =
  | 'layout.not_object'
  | 'layout.format'
  | 'layout.unknown_key'
  | 'layout.missing_field'
  | 'layout.bad_type'
  | 'layout.no_bus'
  | 'layout.bad_bus_name'
  | 'layout.duplicate_bus'
  | 'layout.unknown_bus'
  | 'layout.unused_bus'
  | 'layout.bad_id'
  | 'layout.duplicate_id'
  | 'layout.unknown_model'
  | 'layout.missing_joint'
  | 'layout.extra_joint'
  | 'layout.pair_not_allowed'
  | 'layout.pair_bus_mismatch'
  | 'layout.pair_model_mismatch'
  | 'layout.bad_sign'
  | 'layout.bad_threshold';

/** Một lỗi của file: mã, đường dẫn trong file (`arm.arm_left_elbow_flex.b.id`), câu tiếng Việt cho người sửa file. */
export interface LayoutIssue {
  readonly code: LayoutIssueCode;
  readonly path: string;
  readonly message: string;
}

/** Kết quả kiểm. */
export type LayoutResult =
  | { readonly ok: true; readonly layout: M1LiteLayout }
  | { readonly ok: false; readonly issues: readonly LayoutIssue[] };

const BUS_NAME = /^[a-z][a-z0-9_]{0,31}$/;
const TOP_KEYS = [
  'format',
  'name',
  'hardwareVerified',
  'note',
  'buses',
  'arm',
  'wheels',
  'lift',
  'pairMonitor',
];
const REQUIRED_TOP = ['format', 'name', 'hardwareVerified', 'buses', 'arm', 'wheels', 'lift'];
const SERVO_KEYS = ['bus', 'id', 'model'];
const PAIR_KEYS = ['bus', 'id', 'model', 'sign'];
const MONITOR_KEYS = Object.keys(M1_LITE_DEFAULT_PAIR_MONITOR) as (keyof PairMonitorConfig)[];

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * Kiểm một file cấu hình servo (đã `JSON.parse`), không IO. Trả `layout` khi hợp lệ, ngược lại mọi lỗi tìm được.
 * Lỗi khi: không phải object; `format` sai; khoá lạ hay thiếu ở mọi cấp; `buses` rỗng, tên sai mẫu hay trùng; servo
 * nằm trên bus không khai, hay bus khai mà không servo nào dùng; ID không nguyên trong 0–252 hay trùng trên cùng bus
 * (tính cả servo B, bánh, lift); model không có trong `M1_LITE_SERVO_MODELS`; thiếu hay thừa khớp so với 12 khớp tay,
 * thiếu hay thừa bánh; servo B ở khớp ngoài `M1_LITE_PAIRABLE_JOINTS`, khác bus hay khác model với A, `sign` khác ±1;
 * ngưỡng cặp không hữu hạn, không dương, `faultCycles` không nguyên, dưới `M1_LITE_PAIR_MONITOR_MIN` hay vượt
 * `M1_LITE_PAIR_MONITOR_MAX`.
 */
export function parseM1LiteLayout(raw: unknown): LayoutResult {
  const issues: LayoutIssue[] = [];
  const add = (code: LayoutIssueCode, path: string, message: string): void => {
    issues.push({ code, path, message });
  };

  if (!isObj(raw)) {
    add('layout.not_object', '', 'File cấu hình servo phải là một object JSON.');
    return { ok: false, issues };
  }
  checkKeys(raw, '', TOP_KEYS, REQUIRED_TOP, add);

  if (raw['format'] !== M1_LITE_LAYOUT_FORMAT && 'format' in raw) {
    add(
      'layout.format',
      'format',
      `Định dạng "${typeof raw['format'] === 'string' ? raw['format'] : show(raw['format'])}" không được hỗ trợ; cần "${M1_LITE_LAYOUT_FORMAT}".`,
    );
  }
  if ('name' in raw && (typeof raw['name'] !== 'string' || raw['name'] === '')) {
    add('layout.bad_type', 'name', 'Trường "name" phải là chuỗi khác rỗng.');
  }
  if ('hardwareVerified' in raw && typeof raw['hardwareVerified'] !== 'boolean') {
    add(
      'layout.bad_type',
      'hardwareVerified',
      'Trường "hardwareVerified" phải là true hoặc false.',
    );
  }
  if ('note' in raw && typeof raw['note'] !== 'string') {
    add('layout.bad_type', 'note', 'Trường "note" phải là chuỗi.');
  }

  // Bus.
  const buses: string[] = [];
  const rawBuses = raw['buses'];
  if ('buses' in raw) {
    if (!Array.isArray(rawBuses)) {
      add('layout.bad_type', 'buses', 'Trường "buses" phải là danh sách tên bus.');
    } else if (rawBuses.length === 0) {
      add('layout.no_bus', 'buses', 'Phải khai ít nhất một bus.');
    } else {
      rawBuses.forEach((b, i) => {
        if (typeof b !== 'string' || !BUS_NAME.test(b)) {
          add(
            'layout.bad_bus_name',
            `buses.${i}`,
            `Tên bus ${show(b)} không hợp lệ: chữ thường, số, gạch dưới, bắt đầu bằng chữ, tối đa 32 ký tự.`,
          );
        } else if (buses.includes(b)) {
          add('layout.duplicate_bus', `buses.${i}`, `Bus "${b}" khai hai lần.`);
        } else {
          buses.push(b);
        }
      });
    }
  }
  const busesKnown = Array.isArray(rawBuses);

  // Mọi servo, để kiểm ID trùng trên cùng bus và bus không dùng.
  const seen = new Map<string, string>(); // `${bus}#${id}` -> đường dẫn servo đầu tiên
  const usedBuses = new Set<string>();

  const servo = (v: unknown, path: string, pair: boolean): ServoRef | PairServoRef | null => {
    if (!isObj(v)) {
      add(
        'layout.bad_type',
        path,
        `"${path}" phải là object {bus, id, model${pair ? ', sign' : ''}}.`,
      );
      return null;
    }
    const keys = pair ? PAIR_KEYS : SERVO_KEYS;
    const before = issues.length;
    checkKeys(v, path, keys, keys, add);
    const { bus, id, model, sign } = v;
    if ('bus' in v) {
      if (typeof bus !== 'string') {
        add('layout.bad_type', `${path}.bus`, `"${path}.bus" phải là tên bus (chuỗi).`);
      } else {
        usedBuses.add(bus);
        if (busesKnown && !buses.includes(bus)) {
          add(
            'layout.unknown_bus',
            `${path}.bus`,
            `Servo "${path}" nằm trên bus "${bus}" nhưng bus này không có trong "buses".`,
          );
        }
      }
    }
    if ('id' in v) {
      if (
        typeof id !== 'number' ||
        !Number.isInteger(id) ||
        id < 0 ||
        Object.is(id, -0) ||
        id > SERVO_ID_MAX
      ) {
        add(
          'layout.bad_id',
          `${path}.id`,
          `ID của "${path}" phải là số nguyên từ 0 tới ${SERVO_ID_MAX} (có ${show(id)}).`,
        );
      } else if (typeof bus === 'string') {
        const key = `${bus}#${id}`;
        const first = seen.get(key);
        if (first !== undefined) {
          add(
            'layout.duplicate_id',
            `${path}.id`,
            `ID ${id} trên bus "${bus}" bị trùng: "${first}" và "${path}" cùng dùng.`,
          );
        } else {
          seen.set(key, path);
        }
      }
    }
    if (
      'model' in v &&
      (typeof model !== 'string' || !Object.hasOwn(M1_LITE_SERVO_MODELS, model))
    ) {
      add(
        'layout.unknown_model',
        `${path}.model`,
        `Model ${show(model)} của "${path}" không có trong bảng servo; chỉ nhận ${Object.keys(M1_LITE_SERVO_MODELS).join(', ')}.`,
      );
    }
    if (pair && 'sign' in v && sign !== 1 && sign !== -1) {
      add(
        'layout.bad_sign',
        `${path}.sign`,
        `Dấu servo B "${path}" phải là 1 (cùng chiều A) hoặc -1 (ngược chiều A), có ${show(sign)}.`,
      );
    }
    if (issues.length !== before) return null;
    return pair
      ? { bus: bus as string, id: id as number, model: model as string, sign: sign as 1 | -1 }
      : { bus: bus as string, id: id as number, model: model as string };
  };

  // Tay.
  const arm: Record<string, ArmJointServos> = {};
  const rawArm = raw['arm'];
  if ('arm' in raw && !isObj(rawArm)) {
    add('layout.bad_type', 'arm', 'Trường "arm" phải là object, mỗi khoá là một khớp tay.');
  } else if (isObj(rawArm)) {
    for (const j of Object.keys(rawArm)) {
      if (!M1_LITE_ARM_JOINTS.includes(j)) {
        add(
          'layout.extra_joint',
          `arm.${j}`,
          `Khớp "${j}" không thuộc 12 khớp tay (arm_left_/arm_right_ × ${M1_LITE_ARM_JOINT_NAMES.join(', ')}).`,
        );
      }
    }
    for (const j of M1_LITE_ARM_JOINTS) {
      if (!(j in rawArm)) {
        add('layout.missing_joint', `arm.${j}`, `Thiếu khớp "${j}" trong "arm".`);
        continue;
      }
      const e = rawArm[j];
      const path = `arm.${j}`;
      if (!isObj(e)) {
        add('layout.bad_type', path, `"${path}" phải là object {a, b?}.`);
        continue;
      }
      checkKeys(e, path, ['a', 'b'], ['a'], add);
      const a = 'a' in e ? servo(e['a'], `${path}.a`, false) : null;
      let b: PairServoRef | null = null;
      if ('b' in e) {
        const short = j.replace(/^arm_(left|right)_/, '');
        if (!M1_LITE_PAIRABLE_JOINTS.includes(short)) {
          add(
            'layout.pair_not_allowed',
            `${path}.b`,
            `Khớp "${j}" không được ghép đôi; chỉ ${M1_LITE_PAIRABLE_JOINTS.join(', ')} có servo B.`,
          );
        }
        b = servo(e['b'], `${path}.b`, true) as PairServoRef | null;
        if (a && b) {
          if (a.bus !== b.bus) {
            add(
              'layout.pair_bus_mismatch',
              `${path}.b.bus`,
              `Servo B của "${j}" phải cùng bus với servo A ("${a.bus}"), để lệnh và đọc cặp đi trong cùng một gói.`,
            );
          }
          if (a.model !== b.model) {
            add(
              'layout.pair_model_mismatch',
              `${path}.b.model`,
              `Servo B của "${j}" phải cùng model với servo A ("${a.model}"), để so lệch và chênh tải có nghĩa.`,
            );
          }
        }
      }
      if (a) arm[j] = b ? { a, b } : { a };
    }
  }

  // Bánh.
  const wheels: Record<string, ServoRef> = {};
  const rawWheels = raw['wheels'];
  if ('wheels' in raw && !isObj(rawWheels)) {
    add(
      'layout.bad_type',
      'wheels',
      `Trường "wheels" phải là object với ${M1_LITE_WHEELS.join(', ')}.`,
    );
  } else if (isObj(rawWheels)) {
    for (const w of Object.keys(rawWheels)) {
      if (!(M1_LITE_WHEELS as readonly string[]).includes(w)) {
        add(
          'layout.extra_joint',
          `wheels.${w}`,
          `Bánh "${w}" lạ; chỉ nhận ${M1_LITE_WHEELS.join(', ')}.`,
        );
      }
    }
    for (const w of M1_LITE_WHEELS) {
      if (!(w in rawWheels)) {
        add('layout.missing_joint', `wheels.${w}`, `Thiếu bánh "${w}" trong "wheels".`);
        continue;
      }
      const s = servo(rawWheels[w], `wheels.${w}`, false);
      if (s) wheels[w] = s;
    }
  }

  // Lift.
  const lift = 'lift' in raw ? servo(raw['lift'], 'lift', false) : null;

  // Bus khai mà không servo nào dùng: thường là gõ nhầm tên, và mỗi bus là một cổng người dùng phải chọn.
  for (const b of buses) {
    if (!usedBuses.has(b)) {
      add('layout.unused_bus', 'buses', `Bus "${b}" được khai nhưng không có servo nào trên đó.`);
    }
  }

  // Ngưỡng cặp.
  let pairMonitor: PairMonitorConfig = { ...M1_LITE_DEFAULT_PAIR_MONITOR };
  if ('pairMonitor' in raw) {
    const m = raw['pairMonitor'];
    if (!isObj(m)) {
      add('layout.bad_type', 'pairMonitor', 'Trường "pairMonitor" phải là object.');
    } else {
      checkKeys(m, 'pairMonitor', MONITOR_KEYS, [], add);
      const out: Record<string, number> = { ...M1_LITE_DEFAULT_PAIR_MONITOR };
      for (const k of MONITOR_KEYS) {
        if (!(k in m)) continue;
        const v = m[k];
        const max = M1_LITE_PAIR_MONITOR_MAX[k];
        const min = M1_LITE_PAIR_MONITOR_MIN[k];
        const intOnly = k === 'faultCycles';
        if (
          typeof v !== 'number' ||
          !Number.isFinite(v) ||
          v <= 0 ||
          v < min ||
          v > max ||
          (intOnly && !Number.isInteger(v))
        ) {
          add(
            'layout.bad_threshold',
            `pairMonitor.${k}`,
            `Ngưỡng "${k}" phải là số ${intOnly ? 'nguyên ' : ''}hữu hạn, từ ${min} tới ${max} (có ${show(v)}).`,
          );
        } else {
          out[k] = v;
        }
      }
      pairMonitor = out as unknown as PairMonitorConfig;
    }
  }

  if (issues.length > 0 || lift === null) {
    return { ok: false, issues };
  }
  const note = raw['note'];
  const layout: M1LiteLayout = {
    format: M1_LITE_LAYOUT_FORMAT,
    mode: 'di_dong',
    name: raw['name'] as string,
    hardwareVerified: raw['hardwareVerified'] as boolean,
    ...(typeof note === 'string' ? { note } : {}),
    buses,
    arm,
    wheels,
    lift,
    pairMonitor,
  };
  return { ok: true, layout };
}

function checkKeys(
  o: Obj,
  path: string,
  allowed: readonly string[],
  required: readonly string[],
  add: (code: LayoutIssueCode, path: string, message: string) => void,
): void {
  const at = (k: string): string => (path === '' ? k : `${path}.${k}`);
  for (const k of Object.keys(o)) {
    if (!allowed.includes(k)) {
      add(
        'layout.unknown_key',
        at(k),
        `Khoá "${at(k)}" không được nhận (chỉ ${allowed.join(', ')}); kiểm lại chính tả.`,
      );
    }
  }
  for (const k of required) {
    if (!(k in o)) add('layout.missing_field', at(k), `Thiếu trường bắt buộc "${at(k)}".`);
  }
}

/** Lỗi nạp file cấu hình servo; `issues` là toàn bộ lỗi tìm được. */
export class M1LiteLayoutError extends Error {
  readonly issues: readonly LayoutIssue[];
  constructor(issues: readonly LayoutIssue[]) {
    super(
      `File cấu hình servo M1 bản gọn không hợp lệ (${issues.length} lỗi): ` +
        issues.map((i) => `${i.path || '(gốc)'}: ${i.message}`).join(' '),
    );
    this.name = 'M1LiteLayoutError';
    this.issues = issues;
  }
}

/** Như `parseM1LiteLayout` nhưng ném `M1LiteLayoutError` khi file sai (fail closed). */
export function loadM1LiteLayout(raw: unknown): M1LiteLayout {
  const r = parseM1LiteLayout(raw);
  if (!r.ok) throw new M1LiteLayoutError(r.issues);
  return r.layout;
}

// ---- Suy ra từ cấu hình ----

/**
 * Khung nhìn trạm bàn của một file đã kiểm: cùng bus, cùng phần tay (cùng ID, cùng calibration), không bánh, không
 * lift. Thiết bị dựng trên khung này không đọc, ghi hay đồng bộ tới ID bánh/lift; dừng khẩn vẫn là gói quảng bá 254
 * trên mọi bus, đọc lại chỉ các ID tay.
 */
export function m1LiteArmOnly(layout: M1LiteLayout): M1LiteLayout {
  return { ...layout, mode: 'tram_ban', wheels: {}, lift: null };
}

/** Vai trò một servo vật lý. */
export type PhysicalServoRole = 'arm' | 'pair_b' | 'wheel' | 'lift';

/** Một servo vật lý. `name`: tên trong file calibration LeRobot (lift không có trong file đó nhưng vẫn có tên). */
export interface PhysicalServo extends ServoRef {
  readonly name: string;
  readonly role: PhysicalServoRole;
  /** Khớp tay servo này lái; bánh, lift: `null`. */
  readonly joint: string | null;
}

/** Tên lift trong danh sách servo vật lý (trùng tiền tố feature `lift_axis.height_mm`). */
export const M1_LITE_LIFT_NAME = 'lift_axis';

/**
 * Mọi servo vật lý theo thứ tự: 12 khớp tay (servo B đứng ngay sau A), 3 bánh, lift. Servo A mang tên khớp, servo B
 * mang `<khớp>_b`, bánh mang tên kiểu LeKiwi.
 */
export function m1LitePhysicalServos(layout: M1LiteLayout): PhysicalServo[] {
  const out: PhysicalServo[] = [];
  for (const j of M1_LITE_ARM_JOINTS) {
    const e = layout.arm[j]!;
    out.push({ ...e.a, name: j, role: 'arm', joint: j });
    if (e.b) {
      const { bus, id, model } = e.b;
      out.push({ bus, id, model, name: `${j}${M1_LITE_PAIR_B_SUFFIX}`, role: 'pair_b', joint: j });
    }
  }
  for (const w of M1_LITE_WHEELS) {
    const s = layout.wheels[w];
    if (s) out.push({ ...s, name: w, role: 'wheel', joint: null });
  }
  if (layout.lift) out.push({ ...layout.lift, name: M1_LITE_LIFT_NAME, role: 'lift', joint: null });
  return out;
}

/**
 * Mọi ID vật lý theo bus, tăng dần, mỗi bus khai đúng một mục (cho gói tắt torque quảng bá lúc dừng khẩn và kiểm
 * đủ servo khi kết nối). Gồm servo B, bánh và lift.
 */
export function m1LiteBusIds(layout: M1LiteLayout): Readonly<Record<string, readonly number[]>> {
  const out: Record<string, number[]> = Object.fromEntries(layout.buses.map((b) => [b, []]));
  for (const s of m1LitePhysicalServos(layout)) out[s.bus]!.push(s.id);
  for (const ids of Object.values(out)) ids.sort((x, y) => x - y);
  return out;
}

/**
 * Servo có mục trong file calibration LeRobot, theo thứ tự ghi: servo tay (A tên khớp, B tên `<khớp>_b`) và 3 bánh
 * (offset 0, biên 0–4095 như LeKiwi). Lift không có: zero lấy bằng về gốc mỗi phiên (docs mục 7.1).
 */
export function m1LiteCalibrationServos(layout: M1LiteLayout): PhysicalServo[] {
  return m1LitePhysicalServos(layout).filter((s) => s.role !== 'lift');
}

/** Một cặp ghép đôi cho giám sát lệch và chênh tải. */
export interface ServoPair {
  readonly joint: string;
  readonly bus: string;
  readonly model: string;
  readonly a: { readonly name: string; readonly id: number };
  readonly b: { readonly name: string; readonly id: number };
  /** Chiều quay B so với A: goal B = theo dấu này; vị trí B đổi về khung khớp nhân dấu này. */
  readonly sign: 1 | -1;
}

/** Các cặp ghép đôi theo thứ tự khớp; tay đơn thì rỗng. */
export function m1LitePairs(layout: M1LiteLayout): ServoPair[] {
  const out: ServoPair[] = [];
  for (const j of M1_LITE_ARM_JOINTS) {
    const e = layout.arm[j]!;
    if (!e.b) continue;
    out.push({
      joint: j,
      bus: e.a.bus,
      model: e.a.model,
      a: { name: j, id: e.a.id },
      b: { name: `${j}${M1_LITE_PAIR_B_SUFFIX}`, id: e.b.id },
      sign: e.b.sign,
    });
  }
  return out;
}

/**
 * Feature của dataset: chỉ phụ thuộc chế độ (`di_dong` luôn `M1_LITE_FEATURES`, `tram_ban` luôn
 * `M1_LITE_TRAM_BAN_FEATURES`), không phụ thuộc servo đơn hay ghép đôi.
 */
export function m1LiteFeatureNames(layout: M1LiteLayout): readonly string[] {
  return m1LiteFeaturesOf(layout.mode);
}
