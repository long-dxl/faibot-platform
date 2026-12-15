// SPDX-License-Identifier: Apache-2.0
// Nguồn lệnh chuyển động từ UI (C5 `RuntimeMotionApi`, bản gọn): bàn phím và gamepad gửi lệnh có số thứ tự, hạn sống và
// deadman; worker giữ lệnh hợp lệ gần nhất của từng nguồn và mỗi tick trả "ý định" (vận tốc thân, tốc độ lift, tốc độ
// jog khớp tay). Không có tham số nào ở đây nới lớp an toàn: kẹp trần, dốc gia tốc, giới hạn mềm, bước tối đa nằm ở
// `motion/driver.ts` và `safety/filter.ts`.
import type {
  MotionAck,
  MotionCommand,
  MotionConfig,
  MotionSource,
  ContractError,
} from '@faibotic/contracts';
import { BASE_WATCHDOG_DEFAULT_MS, DEFAULT_MOTION_KEYMAP } from '@faibotic/contracts';
import { failure } from '../errors.ts';

/** Nguồn UI lái được (nguồn `policy` không lái đế, lift hay jog: mục 1.1 điều 1 của tài liệu bản gọn). */
export const UI_SOURCES = ['keyboard', 'gamepad'] as const;
const ALL_SOURCES: readonly MotionSource[] = ['keyboard', 'gamepad', 'policy'];

/** Cấu hình mặc định: bảng phím LeKiwi, ba mức 0,1/0,2/0,3 m/s và 30/60/90 độ/s, nâng 150 mm/s, gửi lại 50 ms. */
export const DEFAULT_MOTION_CONFIG: MotionConfig = {
  keymap: DEFAULT_MOTION_KEYMAP,
  speedLevels: [
    { linearMps: 0.1, angularDps: 30 },
    { linearMps: 0.2, angularDps: 60 },
    { linearMps: 0.3, angularDps: 90 },
  ],
  liftMmPerS: 150,
  resendMs: 50,
  jogUnitsPerS: 30,
};

/** Trần hợp lý cho số trong lệnh UI (chặn số sai đơn vị); trần an toàn thật nằm ở `capabilities.base`/`lift`. */
const COMMAND_CAPS = { linearMps: 5, angularDps: 720, liftMmPerS: 1000, jogUnitsPerS: 1000 };

const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

/** Kiểm cấu hình; trả lý do sai hoặc `null`. `watchdogMs`: hạn watchdog nguồn của đế (vắng `base`: 250). */
export function validateMotionConfig(c: MotionConfig, watchdogMs: number): string | null {
  if (typeof c !== 'object' || c === null) return 'cấu hình không phải object';
  const km: unknown = c.keymap;
  if (typeof km !== 'object' || km === null) return 'thiếu keymap';
  const fields = Object.keys(DEFAULT_MOTION_KEYMAP);
  const keys: string[] = [];
  for (const f of fields) {
    const k = (km as Record<string, unknown>)[f];
    if (typeof k !== 'string' || k === '' || k !== k.toLowerCase())
      return `keymap.${f} không hợp lệ`;
    keys.push(k);
  }
  if (Object.keys(km).some((k) => !fields.includes(k))) return 'keymap có trường lạ';
  const levels: unknown = c.speedLevels;
  if (!Array.isArray(levels) || levels.length === 0) return 'speedLevels rỗng';
  let prev: { linearMps: number; angularDps: number } | null = null;
  for (const l of levels as { linearMps: unknown; angularDps: unknown }[]) {
    if (!(finite(l.linearMps) && l.linearMps > 0 && l.linearMps <= COMMAND_CAPS.linearMps))
      return 'speedLevels.linearMps không hợp lệ';
    if (!(finite(l.angularDps) && l.angularDps > 0 && l.angularDps <= COMMAND_CAPS.angularDps))
      return 'speedLevels.angularDps không hợp lệ';
    if (prev && (l.linearMps < prev.linearMps || l.angularDps < prev.angularDps))
      return 'speedLevels phải tăng dần';
    prev = { linearMps: l.linearMps, angularDps: l.angularDps };
  }
  if (!(finite(c.liftMmPerS) && c.liftMmPerS > 0 && c.liftMmPerS <= COMMAND_CAPS.liftMmPerS))
    return 'liftMmPerS không hợp lệ';
  if (!(finite(c.resendMs) && c.resendMs > 0 && c.resendMs <= watchdogMs / 3))
    return `resendMs phải trong (0, ${watchdogMs / 3}] (một phần ba watchdog nguồn)`;
  if (c.jogUnitsPerS !== undefined) {
    if (!(
      finite(c.jogUnitsPerS) &&
      c.jogUnitsPerS > 0 &&
      c.jogUnitsPerS <= COMMAND_CAPS.jogUnitsPerS
    ))
      return 'jogUnitsPerS không hợp lệ';
  }
  if (c.jog !== undefined) {
    const jog: unknown = c.jog;
    if (!Array.isArray(jog)) return 'jog không phải mảng';
    if (c.jogUnitsPerS === undefined) return 'có jog mà thiếu jogUnitsPerS';
    for (const b of jog as { key: unknown; joint: unknown; direction: unknown }[]) {
      if (typeof b.key !== 'string' || b.key === '' || b.key !== b.key.toLowerCase())
        return 'jog.key không hợp lệ';
      if (typeof b.joint !== 'string' || b.joint === '') return 'jog.joint không hợp lệ';
      if (b.direction !== 1 && b.direction !== -1) return 'jog.direction phải là 1 hoặc -1';
      keys.push(b.key);
    }
  }
  if (new Set(keys).size !== keys.length) return 'phím trùng nhau';
  return null;
}

/** Phạm vi lái của phiên đang chạy (teleop hoặc ghi có `JointMap.motion`). */
export interface MotionScope {
  /** Khoá đầy đủ của khớp tay jog được. */
  readonly jog: ReadonlySet<string>;
  /** Đế nhận lệnh trong phiên. */
  readonly base: boolean;
  /** Lift nhận lệnh trong phiên. */
  readonly lift: boolean;
}

/** Ý định của một tick, trước mọi lớp kẹp. */
export interface MotionIntent {
  /** Nguồn đang lái (giữ gần nhất trong các nguồn có lệnh khác 0); `null` khi không nguồn nào lái. */
  readonly source: MotionSource | null;
  readonly base: { readonly x: number; readonly y: number; readonly theta: number };
  readonly liftMmPerS: number;
  /** Tốc độ jog theo khoá đầy đủ, chỉ khoá trong phạm vi. */
  readonly joints: Readonly<Record<string, number>>;
  /** Nhóm đang xung đột (`base`, `lift`, hoặc khoá khớp jog); nhóm đó đã dừng. */
  readonly conflicts: readonly string[];
  /** Có nguồn còn giữ deadman nhưng lệnh giữ cuối đã hết hạn (không có lệnh mới): đã cắt về 0. */
  readonly expired: boolean;
  /** Còn nguồn phải nhả (sau dừng khẩn, `reset`, vào phiên). */
  readonly latched: boolean;
}

const ZERO = { x: 0, y: 0, theta: 0 } as const;

interface SourceState {
  /** Số thứ tự lớn nhất đã thấy; -1 là chưa có. */
  seq: number;
  deadman: boolean;
  cmd: MotionCommand | null;
  /** Hạn của lệnh giữ cuối theo `clock.now()` của worker. */
  until: number;
  /** `clock.now()` lúc nhận lệnh giữ cuối. */
  at: number;
  /** Đang giữ lúc dừng khẩn: phải nhả (gửi `deadman: false` hoặc để lệnh giữ hết hạn) trước khi lái lại. */
  latched: boolean;
}

/** Nhóm lệnh của một lệnh với giá trị khác 0: `base`, `lift`, từng khoá jog. */
function groupsOf(c: MotionCommand, scope: MotionScope): Map<string, unknown> {
  const g = new Map<string, unknown>();
  const b = c.base;
  if (scope.base && b && (b.x !== 0 || b.y !== 0 || b.theta !== 0)) g.set('base', b);
  if (scope.lift && c.liftMmPerS !== undefined && c.liftMmPerS !== 0) g.set('lift', c.liftMmPerS);
  for (const [k, v] of Object.entries(c.joints ?? {})) if (v !== 0 && scope.jog.has(k)) g.set(k, v);
  return g;
}

/**
 * Bộ nhận lệnh của mọi nguồn trong vòng đời control.worker (số thứ tự tăng nghiêm ngặt theo từng nguồn, không đặt lại
 * giữa các phiên). `now`: đồng hồ đơn điệu của runtime; `wall`: `timeOrigin + now()` để đổi `MotionCommand.t`.
 */
export class MotionSources {
  private readonly state = new Map<MotionSource, SourceState>(
    ALL_SOURCES.map((s) => [
      s,
      { seq: -1, deadman: false, cmd: null, until: -Infinity, at: -Infinity, latched: false },
    ]),
  );
  private scope: MotionScope | null = null;
  private wd = BASE_WATCHDOG_DEFAULT_MS;
  private conflictKey = '';
  private cfg: MotionConfig = DEFAULT_MOTION_CONFIG;

  constructor(
    private readonly now: () => number,
    private readonly wall: () => number,
    private readonly onError: (e: ContractError) => void,
  ) {}

  get config(): MotionConfig {
    return this.cfg;
  }

  /** Hạn watchdog nguồn hiện dùng (ms). */
  get watchdogMs(): number {
    return this.wd;
  }

  /** `seq` lớn nhất đã nhận theo nguồn (C5 `MotionStatus.lastSeq`). */
  lastSeq(): Partial<Record<MotionSource, number>> {
    const out: Partial<Record<MotionSource, number>> = {};
    for (const [k, s] of this.state) if (s.seq >= 0) out[k] = s.seq;
    return out;
  }

  /** Đổi cấu hình (đã kiểm); sai thì ném `runtime.invalid_argument`, giữ cấu hình cũ. */
  setConfig(c: MotionConfig): void {
    const why = validateMotionConfig(c, this.wd);
    if (why) throw failure('runtime.invalid_argument', `MotionConfig: ${why}`);
    this.cfg = structuredClone(c);
  }

  /** Đặt hạn watchdog nguồn theo `base.watchdogMs` của follower (vắng: 250). */
  setWatchdogMs(ms: number | undefined): void {
    this.wd = ms ?? BASE_WATCHDOG_DEFAULT_MS;
  }

  /** Gắn phạm vi của phiên mới (`null`: không có phiên nhận lệnh UI, kể cả `rollout`). */
  bind(scope: MotionScope | null): void {
    this.scope = scope;
    this.conflictKey = '';
  }

  get bound(): MotionScope | null {
    return this.scope;
  }

  private holding(s: SourceState, now: number): boolean {
    return s.deadman && now <= s.until;
  }

  /** Gỡ chốt của nguồn đã nhả bằng cách để lệnh giữ cuối hết hạn. */
  private expireLatches(now: number): void {
    for (const s of this.state.values()) if (s.latched && !this.holding(s, now)) s.latched = false;
  }

  /**
   * Nguồn đang giữ deadman phải nhả trước khi lái lại. Gọi khi dừng khẩn, `reset`, và khi vào phiên (phím còn giữ từ
   * trước không được làm robot chạy ngay khi phiên mở).
   */
  latchHeld(): void {
    const now = this.now();
    for (const s of this.state.values()) if (this.holding(s, now)) s.latched = true;
  }

  /** Còn nguồn phải nhả. */
  get latched(): boolean {
    this.expireLatches(this.now());
    for (const s of this.state.values()) if (s.latched) return true;
    return false;
  }

  /** Dừng mọi nguồn (lệnh sai không rõ nguồn). Không gỡ chốt nhả. */
  private stopAll(): void {
    for (const s of this.state.values()) {
      s.deadman = false;
      s.cmd = null;
    }
  }

  /**
   * Nhận một lệnh (C5 `setMotionCommand`). Lệnh sai: ném `runtime.invalid_argument` và nguồn đó dừng như
   * `deadman: false`. Cũ (số thứ tự không tăng), hết hạn, hay `t` lệch đồng hồ worker quá watchdog:
   * `runtime.motion_source_stale`; lệnh dừng có số thứ tự mới luôn được áp (dừng luôn an toàn). Lệnh giữ của nguồn đang
   * chờ nhả: `runtime.motion_locked` (vẫn gia hạn chốt, để phím còn giữ không tự gỡ chốt). Ngoài phiên nhận lệnh UI
   * (không phiên, `rollout`): `accepted: false`, không mã; `deadman: false` vẫn được ghi nhận để gỡ chốt.
   */
  receive(c: MotionCommand): MotionAck {
    if (typeof c !== 'object' || c === null || !ALL_SOURCES.includes(c.source)) {
      this.stopAll();
      throw failure('runtime.invalid_argument', 'MotionCommand: source không hợp lệ', {
        field: 'source',
      });
    }
    const st = this.state.get(c.source)!;
    const bad = (field: string, message: string): never => {
      st.deadman = false;
      st.cmd = null;
      throw failure('runtime.invalid_argument', `MotionCommand: ${message}`, {
        field,
        source: c.source,
      });
    };
    if (!(Number.isSafeInteger(c.seq) && c.seq >= 0))
      bad('seq', 'seq phải là số nguyên an toàn ≥ 0');
    if (!finite(c.t)) bad('t', 't không hữu hạn');
    if (!(finite(c.ttlMs) && c.ttlMs > 0 && c.ttlMs <= this.wd))
      bad('ttlMs', `ttlMs phải trong (0, ${this.wd}]`);
    if (typeof c.deadman !== 'boolean') bad('deadman', 'deadman không phải boolean');
    if (c.base !== undefined) {
      const b: unknown = c.base;
      if (typeof b !== 'object' || b === null) bad('base', 'base không phải object');
      const { x, y, theta } = c.base;
      if (![x, y, theta].every(finite)) bad('base', 'base có số không hữu hạn');
      if (Math.hypot(x, y) > COMMAND_CAPS.linearMps || Math.abs(theta) > COMMAND_CAPS.angularDps)
        bad('base', 'base vượt mức hợp lý');
    }
    if (c.liftMmPerS !== undefined) {
      if (!finite(c.liftMmPerS) || Math.abs(c.liftMmPerS) > COMMAND_CAPS.liftMmPerS)
        bad('liftMmPerS', 'liftMmPerS không hợp lệ');
    }
    if (c.joints !== undefined) {
      const j: unknown = c.joints;
      if (typeof j !== 'object' || j === null) bad('joints', 'joints không phải object');
      for (const [k, v] of Object.entries(c.joints)) {
        if (!finite(v) || Math.abs(v) > COMMAND_CAPS.jogUnitsPerS)
          bad('joints', `tốc độ jog ${k} không hợp lệ`);
        if (this.scope && c.source !== 'policy' && !this.scope.jog.has(k))
          bad('joints', `khớp ${k} không nằm trong JointMap.motion`);
      }
    }
    if (c.seq <= st.seq) return { accepted: false, code: 'runtime.motion_source_stale' };
    st.seq = c.seq;
    const now = this.now();
    const wall = this.wall();
    // Hạn theo đồng hồ đơn điệu của worker: min(lúc nhận + watchdog, t + ttlMs).
    const skew = c.t - wall;
    const until = Math.min(now + this.wd, now + skew + c.ttlMs);
    const stale = Math.abs(skew) > this.wd || until < now;
    if (!c.deadman) {
      st.deadman = false;
      st.cmd = null;
      st.latched = false;
      this.afterChange();
      return stale
        ? { accepted: false, code: 'runtime.motion_source_stale' }
        : { accepted: this.scope !== null };
    }
    if (stale) return { accepted: false, code: 'runtime.motion_source_stale' };
    st.deadman = true;
    st.cmd = c;
    st.until = until;
    st.at = now;
    this.expireLatches(now);
    if (st.latched || this.latched) {
      return { accepted: false, code: 'runtime.motion_locked' };
    }
    if (this.scope === null) return { accepted: false };
    if (c.source === 'policy') return { accepted: false };
    const conflicts = this.conflicts(now);
    this.afterChange(conflicts);
    if (conflicts.length > 0 && groupsOfOrEmpty(c, this.scope).some((g) => conflicts.includes(g))) {
      return { accepted: false, code: 'runtime.motion_source_conflict' };
    }
    return { accepted: true };
  }

  /** Báo `runtime.motion_source_conflict` một lần mỗi khi tập nhóm xung đột đổi sang không rỗng. */
  private afterChange(conflicts: readonly string[] = this.conflicts(this.now())): void {
    const key = conflicts.join(',');
    if (key !== '' && key !== this.conflictKey) {
      this.onError({
        code: 'runtime.motion_source_conflict',
        message: `bàn phím và gamepad cùng giữ deadman với lệnh khác 0 cho ${key}; đã dừng nhóm đó`,
        detail: { groups: key },
      });
    }
    this.conflictKey = key;
  }

  /** Nguồn UI đang giữ deadman trong hạn, không bị chốt. */
  private active(now: number): { source: MotionSource; s: SourceState }[] {
    const out: { source: MotionSource; s: SourceState }[] = [];
    for (const source of UI_SOURCES) {
      const s = this.state.get(source)!;
      if (this.holding(s, now) && !s.latched && s.cmd) out.push({ source, s });
    }
    return out;
  }

  private conflicts(now: number): string[] {
    const scope = this.scope;
    if (scope === null) return [];
    const act = this.active(now);
    if (act.length < 2) return [];
    const a = groupsOf(act[0]!.s.cmd!, scope);
    const b = groupsOf(act[1]!.s.cmd!, scope);
    return [...a.keys()].filter((k) => b.has(k));
  }

  /** Ý định của tick hiện tại. */
  intent(): MotionIntent {
    const now = this.now();
    const latched = this.latched;
    let expired = false;
    for (const source of UI_SOURCES) {
      const s = this.state.get(source)!;
      if (s.deadman && !s.latched && now > s.until) expired = true;
    }
    const zero: MotionIntent = {
      source: null,
      base: ZERO,
      liftMmPerS: 0,
      joints: {},
      conflicts: [],
      expired,
      latched,
    };
    const scope = this.scope;
    if (scope === null || latched) return zero;
    const act = this.active(now);
    if (act.length === 0) return zero;
    const conflicts = this.conflicts(now);
    // Gộp theo nhóm: nhóm xung đột dừng; nhóm khác lấy giá trị khác 0 của nguồn có nó (nguồn giữ gần nhất trước).
    act.sort((x, y) => y.s.at - x.s.at);
    let base: MotionIntent['base'] = ZERO;
    let lift = 0;
    const joints: Record<string, number> = {};
    let source: MotionSource | null = null;
    for (const { source: src, s } of [...act].reverse()) {
      const g = groupsOf(s.cmd!, scope);
      for (const [k, v] of g) {
        if (conflicts.includes(k)) continue;
        if (k === 'base') base = v as MotionIntent['base'];
        else if (k === 'lift') lift = v as number;
        else joints[k] = v as number;
      }
      if (g.size > 0) source = src;
    }
    if (source === null) source = act[0]!.source;
    return { source, base, liftMmPerS: lift, joints, conflicts, expired, latched: false };
  }
}

function groupsOfOrEmpty(c: MotionCommand, scope: MotionScope): string[] {
  return [...groupsOf(c, scope).keys()];
}
