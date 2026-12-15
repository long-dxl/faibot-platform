// SPDX-License-Identifier: Apache-2.0
// Bộ dùng chung của test độ bền và edge case (Tầng 1b): ngưỡng, mã test `EC.<nhóm>.<n>`, định nghĩa "crash" và
// tham số fuzz. Ngưỡng chỉ nằm ở `thresholds.json` (Python và tooling đọc cùng file); test không viết số tay.
// Hướng dẫn dùng: packages/runtime/test/ec/README.md.
import raw from './thresholds.json' with { type: 'json' };

/** Ngưỡng Tầng 1b (đã chốt 24/11/2026). Đơn vị ghi trong tên: `Ms` mili giây, tỉ lệ là phân số (0,1 = 10%). */
export interface EcThresholds {
  /** Từ lúc chèn lỗi tới khi runtime vào `fault` (hay `estopping`). */
  readonly faultDetectMs: number;
  /** Từ lúc chèn lỗi tới gói lệnh chuyển động cuối cùng trên dây; sau mốc này tay chỉ giữ vị trí. */
  readonly faultStopMs: number;
  /** Thời gian giữ vị trí (torque bật) sau fault rồi mới tắt lực; mặc định của runtime. */
  readonly faultHoldMs: number;
  /** Hạn dừng khẩn phần mềm, gồm đọc lại xác nhận torque đã tắt. */
  readonly estopMs: number;
  /** Đế tự phanh khi không có lệnh mới quá hạn này (cộng thêm thời gian dốc phanh). */
  readonly baseWatchdogMs: number;
  /** Ghi `Goal_Position` lệch vị trí thật ≤ chừng này bước được coi là "giữ vị trí", không phải lệnh chuyển động. */
  readonly holdToleranceSteps: number;
  /** Pha chèn lỗi trong một chu kỳ 30 Hz (0 = ngay sau gói ghi, 1 = trước gói ghi kế tiếp); lấy ca xấu nhất. */
  readonly injectPhases: readonly number[];
  /** Chu kỳ vòng điều khiển ở 30 Hz. */
  readonly tickMs: number;
  /** Số lần đo đối chứng bằng đồng hồ thật trong e2e. */
  readonly realClockSamples: number;
  /** Ngưỡng cảnh báo (không chặn PR) cho p95 đồng hồ thật, chèn lỗi tới lúc giao diện báo. */
  readonly realClockWarnP95Ms: number;
  /** Camera cũ quá chừng này chu kỳ thì bỏ episode. */
  readonly cameraStaleTicks: number;
  /** Bộ nhớ cuối soak không vượt (1 + memGrowthMax) × mốc đầu. */
  readonly memGrowthMax: number;
  readonly soakMinutes: number;
  readonly soakWarmupMinutes: number;
  readonly soakSampleSeconds: number;
  /** Tỉ lệ lỡ hạn tối đa của mỗi cửa sổ 10 phút. */
  readonly missRateMax: number;
  /** Trung bình 3 cửa sổ cuối không cao hơn 3 cửa sổ đầu quá chừng này điểm phần trăm. */
  readonly missTrendMaxPp: number;
  readonly simSeeds: number;
  readonly simPassMin: number;
  /** Số ca fuzz mỗi đích. */
  readonly fuzzRuns: number;
  /** Seed cố định của bản PR. */
  readonly fuzzSeed: number;
}

export const EC: EcThresholds = Object.freeze({
  ...raw,
  injectPhases: Object.freeze([...raw.injectPhases]),
});

/** Nhóm mã: Platform, Dataset, Mô phỏng (Sim), Chạy dài (soaK), Fuzz. */
export type EcGroup = 'P' | 'D' | 'S' | 'K' | 'F';

/** Mã test `EC.<nhóm>.<n>`; tiêu đề test mở đầu bằng mã rồi dấu hai chấm. */
export const EC_ID = /^EC\.([PDSKF])\.([1-9]\d*)$/;

/** Mã EC ở đầu tiêu đề test (`EC.P.5: ...`), hoặc `null`. Báo cáo nghiệm thu khớp theo hàm này. */
export function ecIdOf(title: string): string | null {
  const m = /^(EC\.[PDSKF]\.[1-9]\d*)(?::|\s)/.exec(title);
  return m ? (m[1] ?? null) : null;
}

/** Tiêu đề test chuẩn: `ec('EC.P.1', 'rút USB giữa teleop')` → `EC.P.1: rút USB giữa teleop`. */
export function ec(id: string, text: string): string {
  if (!EC_ID.test(id)) throw new RangeError(`mã EC sai dạng: ${id}`);
  return `${id}: ${text}`;
}

// ---------- định nghĩa "crash" (EDGE-CASES mục 3.5) ----------

/** Mã lỗi hợp đồng (`bus.*`, `dataset.*`...) của một giá trị ném, hoặc `null`. */
export function contractCode(e: unknown): string | null {
  if (typeof e !== 'object' || e === null) return null;
  const c = (e as { code?: unknown }).code;
  return typeof c === 'string' && /^[a-z0-9_]+\.[a-z0-9_.]+$/.test(c) ? c : null;
}

/** Bộ nhận lỗi "đúng hợp đồng": trả `true` thì lỗi ném ra không tính là crash. */
export type AcceptError = (e: unknown) => boolean;

/** Nhận lỗi có mã mở đầu bằng một trong các tiền tố (`'dataset.'`, `'bus.'`...). */
export const byCode =
  (...prefixes: readonly string[]): AcceptError =>
  (e) => {
    const c = contractCode(e);
    return c !== null && prefixes.some((p) => c.startsWith(p));
  };

/** Nhận lỗi theo `name` của lớp lỗi riêng (ví dụ `CalibrationFormatError`). */
export const byName =
  (...names: readonly string[]): AcceptError =>
  (e) =>
    e instanceof Error && names.includes(e.name);

/** Gộp nhiều bộ nhận. */
export const anyOf =
  (...accept: readonly AcceptError[]): AcceptError =>
  (e) =>
    accept.some((a) => a(e));

/** Kết quả một lần gọi đích fuzz: trả giá trị, hoặc ném lỗi đúng hợp đồng. */
export type Outcome<T> =
  { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: unknown };

/** Lỗi "crash": `TypeError`, `RangeError`, tràn ngăn xếp, hay bất cứ thứ gì bộ nhận không nhận. */
export class EcCrash extends Error {
  override readonly name = 'EcCrash';
  constructor(
    message: string,
    readonly thrown: unknown,
  ) {
    super(message);
  }
}

const describeThrown = (e: unknown): string =>
  e instanceof Error ? `${e.name}: ${e.message}` : `giá trị ném ${JSON.stringify(e)}`;

/** Gọi `fn`; lỗi không được `accept` nhận thì ném `EcCrash` (fast-check thu gọn ca từ đó). */
export function noCrash<T>(fn: () => T, accept: AcceptError): Outcome<T> {
  try {
    return { ok: true, value: fn() };
  } catch (e) {
    if (accept(e)) return { ok: false, error: e };
    throw new EcCrash(`crash: ${describeThrown(e)}`, e);
  }
}

/** Như `noCrash` cho hàm bất đồng bộ (promise bị từ chối cũng xét như lỗi ném). */
export async function noCrashAsync<T>(
  fn: () => Promise<T>,
  accept: AcceptError,
): Promise<Outcome<T>> {
  try {
    return { ok: true, value: await fn() };
  } catch (e) {
    if (accept(e)) return { ok: false, error: e };
    throw new EcCrash(`crash: ${describeThrown(e)}`, e);
  }
}

/**
 * Chụp `Object.prototype` (và `Array.prototype`) để kiểm "không làm bẩn prototype": gọi trả về hàm kiểm, ném nếu có
 * khoá mới.
 */
export function prototypeGuard(): () => void {
  const before = [Object.prototype, Array.prototype].map((p) => Reflect.ownKeys(p).length);
  return () => {
    const after = [Object.prototype, Array.prototype].map((p) => Reflect.ownKeys(p).length);
    if (after[0] !== before[0] || after[1] !== before[1]) {
      throw new EcCrash(
        'prototype bị sửa (Object.prototype hoặc Array.prototype có khoá mới)',
        null,
      );
    }
  };
}

// ---------- tham số fuzz ----------

type Env = Readonly<Record<string, string | undefined>>;
const env = (): Env =>
  (globalThis as { process?: { env?: Env } }).process?.env ?? ({} satisfies Env);

/** Tham số chạy một đích fuzz (truyền thẳng vào `fc.assert`). */
export interface FuzzParams {
  readonly numRuns: number;
  readonly seed: number;
  /** Kết thúc ngay ở ca hỏng đầu (thu gọn vẫn chạy); in seed và đường để chạy lại. */
  readonly endOnFailure: true;
}

/**
 * Tham số fuzz: bản PR dùng `EC.fuzzSeed` và `EC.fuzzRuns` (tất định). Biến môi trường:
 * `EC_FUZZ_RUNS` (số ca), `EC_FUZZ_SEED` (số, hoặc `random` cho bản đêm: seed được in ra để chạy lại).
 * `scale` < 1 cho đích chậm (mỗi ca có I/O): số ca = ⌈numRuns × scale⌉, ghi rõ trong tiêu đề test.
 */
export function fuzzParams(id: string, scale = 1): FuzzParams {
  const e = env();
  const runs = Number(e['EC_FUZZ_RUNS'] ?? EC.fuzzRuns);
  const s = e['EC_FUZZ_SEED'];
  const seed =
    s === 'random' ? (Date.now() ^ (Math.random() * 0x7fffffff)) | 0 : Number(s ?? EC.fuzzSeed);
  if (s === 'random') console.info(`${id}: EC_FUZZ_SEED=${seed}`);
  return { numRuns: Math.max(1, Math.ceil(runs * scale)), seed, endOnFailure: true };
}
