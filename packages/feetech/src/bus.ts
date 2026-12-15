// SPDX-License-Identifier: Apache-2.0
// StsBus: PING/READ/WRITE/SYNC_READ/SYNC_WRITE qua SerialTransport, có thời hạn và retry ≤ 3.
// Byte gửi lên dây trùng FeetechMotorsBus 0.6.1 (T1.1). Thời hạn mỗi lần thử mặc định như bản vá
// `patch_setPacketTimeout` của LeRobot: thời gian truyền (số byte chờ + 3) + 50 ms.
import {
  FEETECH_INSTRUCTION,
  type EmergencyBusReport,
  STS3215,
  STS3215_CONTROL_TABLE,
  type BusStats,
  type FeetechBus,
  type Reg,
  type SerialTransport,
} from '@faibotic/contracts';
import { encodeInstruction, encodeValue, decodeValue, StatusParser } from './packet.ts';
import { assertWritable, BusError, statusErrorCode } from './status.ts';

/** Số lần thử lại tối đa cho mỗi lệnh (T1.2). */
export const MAX_RETRIES = 3;

/** Tuỳ chọn của `StsBus`. */
export interface StsBusOptions {
  /** Thời hạn cố định cho mỗi lần thử (ms). Bỏ trống: tính theo số byte chờ như LeRobot. */
  readonly timeoutMs?: number;
  /** Phần cộng thêm vào thời gian truyền khi tự tính thời hạn (ms), mặc định 50 như LeRobot. */
  readonly latencyMs?: number;
  /** Số lần thử lại mặc định khi lỗi đường truyền (0…3), mặc định 2 như `num_read_retries` của SO-101. */
  readonly retries?: number;
  /** Baud của bus, để tính thời gian truyền; mặc định 1.000.000. */
  readonly baudRate?: number;
  /** Đồng hồ (ms); phải cùng gốc với đồng hồ transport dùng để chờ. Mặc định `performance.now()`. */
  readonly now?: () => number;
  /** Chờ (ms), cùng đồng hồ với `now`; dùng ở đường khẩn. Mặc định `setTimeout`. */
  readonly sleep?: (ms: number) => Promise<void>;
}

/** Đường khẩn: chờ gửi lại khi không có lần thử dở (ms); ước lượng, đo lại trên kit. */
const ESTOP_RESEND_MS = 2;
/** Đường khẩn: số lần thử lại mỗi lần đọc lại / ghi theo ID. */
const ESTOP_RETRIES = 1;
/** Đường khẩn: hạn cả lượt của một bus (ms, đồng hồ bus); runtime cho cả lượt 400 ms. */
const ESTOP_BUDGET_MS = 300;
/** Đường khẩn: hạn mỗi lần giao gói khẩn cho transport (ms). */
const ESTOP_WRITE_MS = 20;
const TIMED_OUT: unique symbol = Symbol('timed-out');

/** Tuỳ chọn cho một lệnh. */
export interface CallOptions {
  /** Ghi đè số lần thử lại (0…3); `undefined` dùng mặc định của bus. */
  readonly retries?: number | undefined;
  /** Hạn mỗi lần thử (ms) thay cho hạn tự tính (vòng nóng: `ArmCapabilities.hotIoTimeoutMs`). */
  readonly timeoutMs?: number | undefined;
}

/** Lỗi đường truyền: thử lại được. Lỗi servo báo, cổng đóng, rút cáp, tham số sai: không thử lại. */
const RETRYABLE = new Set(['bus.timeout', 'bus.checksum', 'bus.garbage', 'bus.id_mismatch']);

const EMPTY = new Uint8Array(0);

interface Reply {
  readonly error: number;
  readonly data: Uint8Array;
}

interface AttemptOptions {
  /** Lệnh thường: kiểm chốt dừng khẩn trên đường gửi. */
  readonly guarded?: boolean;
  /** Hạn lần thử (ms) thay cho `timeoutFor`. */
  readonly timeoutMs?: number | undefined;
  /** Nhận gói trả lời ngay khi tách được (giữ phần đã nhận khi lần thử hỏng). */
  readonly sink?: Map<number, Reply>;
}

/** Bus STS3215 trên một SerialTransport đã mở. */
export class StsBus implements FeetechBus {
  private readonly counters = { txPackets: 0, rxErrors: 0, retries: 0, lastRoundTripMs: 0 };
  private readonly status = new Map<number, number>();
  private readonly fixedTimeout: number | undefined;
  private readonly latencyMs: number;
  private readonly retries: number;
  private readonly byteMs: number;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  /** Chốt dừng khẩn: bật thì mọi lệnh thường và lần thử lại ném `bus.halted` tới khi `resume()`. */
  private halted = false;
  /** Lần thử (lệnh thường) đang dở; xong (đủ trả lời hoặc hết hạn) thì resolve, không reject. */
  private inflight: Promise<void> | null = null;
  /** Lượt đường khẩn đang chạy (lượt gọi chồng dùng chung báo cáo). */
  private estopRun: Promise<EmergencyBusReport> | null = null;

  /**
   * @param opts số (ms) là thời hạn cố định mỗi lần thử, như bản GĐ0; hoặc `StsBusOptions`.
   * @param now đồng hồ (giữ cho tương thích với chữ ký GĐ0); `opts.now` thắng nếu có cả hai.
   */
  constructor(
    private readonly t: SerialTransport,
    opts: number | StsBusOptions = {},
    now?: () => number,
  ) {
    const o: StsBusOptions = typeof opts === 'number' ? { timeoutMs: opts } : opts;
    this.fixedTimeout = o.timeoutMs;
    this.latencyMs = o.latencyMs ?? 50;
    this.retries = clampRetries(o.retries ?? 2);
    this.byteMs = 10_000 / (o.baudRate ?? STS3215.defaultBaudRate);
    this.now = o.now ?? now ?? (() => performance.now());
    this.sleep =
      o.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, Math.max(0, ms))));
  }

  /** `true` khi chốt dừng khẩn đang bật. */
  get isHalted(): boolean {
    return this.halted;
  }

  /**
   * Đường khẩn (PLAN 3.5, 3.6; C2):
   * 1. bật chốt đồng bộ, trước `await` đầu tiên: lệnh thường và lần thử lại sau đó ném `bus.halted`;
   * 2. gửi ngay một WRITE Torque_Enable = 0 tới ID quảng bá (servo không trả lời), một lần `transport.write`;
   * 3. chờ lần thử đang dở kết thúc (dây lặng), không có thì chờ 2 ms, rồi gửi lại một gói (phủ trường hợp
   *    gói đầu va gói trả lời của servo trên bus bán song công);
   * 4. đọc lại Torque_Enable bằng một SYNC_READ; motor còn bật hoặc thiếu trả lời thì WRITE và READ theo ID.
   * Mọi `await` có hạn; báo cáo trả về trong `ESTOP_BUDGET_MS` theo đồng hồ bus, phần chưa kịp kiểm vào
   * `silent`. Lượt gọi khi lượt trước chưa xong: gửi ngay một gói quảng bá rồi dùng chung báo cáo của lượt
   * đang chạy (hai vòng đọc lại không chạy chồng). Không ném lỗi. Chốt giữ tới `resume()`.
   */
  emergencyTorqueOff(ids: readonly number[]): Promise<EmergencyBusReport> {
    this.halted = true;
    const running = this.estopRun;
    if (running) {
      const extra = this.sendEstop(this.now() + ESTOP_WRITE_MS);
      return Promise.all([running, extra]).then(([r, ok]) =>
        ok && !r.sent ? { ...r, sent: true } : r,
      );
    }
    const run = this.runEstop(ids).finally(() => {
      if (this.estopRun === run) this.estopRun = null;
    });
    this.estopRun = run;
    return run;
  }

  /** Gỡ chốt dừng khẩn. */
  resume(): void {
    this.halted = false;
  }

  /**
   * Cố gắng thêm sau dừng khẩn: một SYNC_WRITE `Goal_Velocity = 0` cho các servo chạy chế độ vận tốc (bánh, lift),
   * đi qua chốt (bus đang chốt sau `emergencyTorqueOff`), để khi torque bật lại servo không quay tiếp theo lệnh cũ.
   * Chỉ ghi đúng thanh ghi này với giá trị 0, không có gói trả lời, một lần giao cho transport có hạn
   * `ESTOP_WRITE_MS`. Gọi khi lượt khẩn đang chạy thì chờ lượt đó xong trước (gói tắt torque luôn đi trước, không
   * bị gói này xếp chen). Không ném: `true` khi gói đã giao cho transport.
   */
  async emergencyStopVelocity(ids: readonly number[]): Promise<boolean> {
    if (ids.length === 0) return false;
    try {
      ids.forEach(checkId);
      if (new Set(ids).size !== ids.length) return false;
      const running = this.estopRun;
      if (running) await running;
      const s = STS3215_CONTROL_TABLE.Goal_Velocity;
      const params: number[] = [s.address, s.size];
      for (const id of ids) params.push(id, ...encodeValue('Goal_Velocity', 0));
      const pkt = encodeInstruction(STS3215.broadcastId, FEETECH_INSTRUCTION.SYNC_WRITE, params);
      const w = this.t.write(pkt);
      w.catch(() => undefined);
      const r = await this.bounded(w, ESTOP_WRITE_MS);
      if (r === TIMED_OUT) return false;
      this.counters.txPackets++;
      return true;
    } catch {
      return false;
    }
  }

  private async runEstop(ids: readonly number[]): Promise<EmergencyBusReport> {
    const deadline = this.now() + ESTOP_BUDGET_MS;
    const wait = this.inflight;
    const te = STS3215_CONTROL_TABLE.Torque_Enable;
    let sent = await this.sendEstop(Math.min(deadline, this.now() + ESTOP_WRITE_MS));
    if (wait) await this.bounded(wait, deadline - this.now());
    else await this.bounded(this.sleep(ESTOP_RESEND_MS), deadline - this.now());
    if (await this.sendEstop(Math.min(deadline, this.now() + ESTOP_WRITE_MS))) sent = true;

    const state = new Map<number, number>();
    let ok = true; // false: một thao tác quá hạn còn treo trên dây, dừng đọc lại
    const syncPkt = encodeInstruction(STS3215.broadcastId, FEETECH_INSTRUCTION.SYNC_READ, [
      te.address,
      te.size,
      ...ids,
    ]);
    const sink = new Map<number, Reply>();
    const r = await this.bounded(
      this.attemptRaw(syncPkt, ids, te.size, {
        sink,
        timeoutMs: Math.min(this.timeoutFor((6 + te.size) * ids.length), deadline - this.now()),
      }).catch(() => null),
      deadline - this.now(),
    );
    if (r === TIMED_OUT) ok = false;
    for (const [id, rep] of sink) state.set(id, decodeValue('Torque_Enable', rep.data));

    for (const id of ids) {
      if (!ok || state.get(id) === 0) continue;
      const left = () => deadline - this.now();
      if (left() <= 0) break;
      try {
        if (state.get(id) !== undefined) {
          const w = await this.bounded(
            this.emergencyCall(id, FEETECH_INSTRUCTION.WRITE, [te.address, 0], 0, deadline),
            left(),
          );
          if (w === TIMED_OUT) {
            ok = false;
            continue;
          }
        }
        const v = await this.bounded(this.emergencyRead(id, deadline), left());
        if (v === TIMED_OUT) ok = false;
        else state.set(id, v);
      } catch {
        // không trả lời: giữ trạng thái đã biết (còn bật) hoặc thiếu (im lặng)
      }
    }
    const stillOn = ids.filter((id) => (state.get(id) ?? 0) !== 0);
    const silent = ids.filter((id) => !state.has(id));
    return { sent, stillOn, silent };
  }

  /** Gửi một gói WRITE Torque_Enable = 0 quảng bá, chờ tới `until`; `true` khi đã giao cho transport. */
  private async sendEstop(until: number): Promise<boolean> {
    const te = STS3215_CONTROL_TABLE.Torque_Enable;
    const pkt = encodeInstruction(STS3215.broadcastId, FEETECH_INSTRUCTION.WRITE, [te.address, 0]);
    try {
      const w = this.t.write(pkt);
      w.catch(() => undefined);
      const r = await this.bounded(w, until - this.now());
      if (r === TIMED_OUT) return false;
      this.counters.txPackets++;
      return true;
    } catch {
      return false; // mất kết nối: báo trong `sent`
    }
  }

  /**
   * Chờ `p` tối đa `ms` (đồng hồ bus); quá hạn trả `TIMED_OUT`, `p` vẫn chạy nền. Bắt đầu đếm sau một lượt
   * macrotask: với đồng hồ giả (`sleep` tua ngay), thao tác không treo xong trước khi bộ đếm kịp tua đồng hồ.
   */
  private async bounded<T>(p: Promise<T>, ms: number): Promise<T | typeof TIMED_OUT> {
    if (ms <= 0) {
      p.catch(() => undefined);
      return TIMED_OUT;
    }
    const start = this.now();
    let settled = false;
    const tracked = p.then(
      (v) => {
        settled = true;
        return v;
      },
      (e: unknown) => {
        settled = true;
        throw e;
      },
    );
    tracked.catch(() => undefined); // quá hạn rồi mới lỗi: không thành lỗi không ai bắt
    const timer = new Promise<typeof TIMED_OUT>((resolve) => {
      setTimeout(() => {
        if (settled) return;
        const left = ms - (this.now() - start);
        if (left <= 0) resolve(TIMED_OUT);
        else void this.sleep(left).then(() => resolve(TIMED_OUT));
      }, 0);
    });
    return Promise.race([tracked, timer]);
  }

  private async emergencyRead(id: number, until: number): Promise<number> {
    const te = STS3215_CONTROL_TABLE.Torque_Enable;
    const r = await this.emergencyCall(
      id,
      FEETECH_INSTRUCTION.READ,
      [te.address, te.size],
      te.size,
      until,
    );
    return decodeValue('Torque_Enable', r.data);
  }

  /** Lệnh theo ID ở đường khẩn: đi qua chốt, thử lại tối đa `ESTOP_RETRIES`; byte lỗi của servo bỏ qua (servo vẫn ghi). */
  private async emergencyCall(
    id: number,
    instr: number,
    params: number[],
    dataLen: number,
    until: number,
  ): Promise<Reply> {
    const pkt = encodeInstruction(id, instr, params);
    for (let i = 0; ; i++) {
      const left = until - this.now();
      if (left <= 0) throw new BusError('bus.timeout', 'hết hạn đường khẩn', { id });
      try {
        const timeoutMs = Math.min(this.timeoutFor(6 + dataLen), left);
        return (await this.attemptRaw(pkt, [id], dataLen, { timeoutMs })).get(id)!;
      } catch (e) {
        if (i >= ESTOP_RETRIES || !(e instanceof BusError) || !RETRYABLE.has(e.code)) throw e;
        this.counters.retries++;
      }
    }
  }

  /** Ping một ID (không thử lại); không trả lời thì `null`. Có trả lời thì đọc Model_Number như SDK. */
  async ping(id: number, opts: CallOptions = {}): Promise<{ model: number } | null> {
    checkId(id);
    try {
      await this.call(id, FEETECH_INSTRUCTION.PING, [], 0, opts.retries ?? 0);
    } catch (e) {
      if (e instanceof BusError && e.code === 'bus.timeout') return null;
      throw e;
    }
    return { model: await this.read('Model_Number', id, opts) };
  }

  async read(reg: Reg, id: number, opts: CallOptions = {}): Promise<number> {
    checkId(id);
    const s = STS3215_CONTROL_TABLE[reg];
    const r = await this.call(
      id,
      FEETECH_INSTRUCTION.READ,
      [s.address, s.size],
      s.size,
      opts.retries,
    );
    return decodeValue(reg, r.data);
  }

  /** Ghi một thanh ghi, chờ gói trạng thái; thanh ghi chỉ-đọc bị chặn trước khi gửi. */
  async write(reg: Reg, id: number, value: number, opts: CallOptions = {}): Promise<void> {
    assertWritable(reg, id);
    checkId(id);
    const s = STS3215_CONTROL_TABLE[reg];
    await this.call(
      id,
      FEETECH_INSTRUCTION.WRITE,
      [s.address, ...encodeValue(reg, value)],
      0,
      opts.retries,
    );
  }

  /**
   * Một gói SYNC_READ cho nhiều servo. Như LeRobot, byte lỗi trong gói trạng thái không làm hỏng lần đọc
   * (đọc lại bằng `lastStatus`); thiếu một servo thì cả lần thử hỏng và thử lại cả gói.
   */
  async syncRead(
    reg: Reg,
    ids: readonly number[],
    opts: CallOptions = {},
  ): Promise<Map<number, number>> {
    if (ids.length === 0) throw new BusError('bus.invalid_argument', 'danh sách ID rỗng');
    ids.forEach(checkId);
    if (new Set(ids).size !== ids.length) {
      throw new BusError('bus.invalid_argument', 'ID trùng trong danh sách', {
        ids: ids.join(','),
      });
    }
    const s = STS3215_CONTROL_TABLE[reg];
    const pkt = encodeInstruction(STS3215.broadcastId, FEETECH_INSTRUCTION.SYNC_READ, [
      s.address,
      s.size,
      ...ids,
    ]);
    const replies = await this.retry(opts.retries, () =>
      this.attempt(pkt, ids, s.size, opts.timeoutMs),
    );
    const out = new Map<number, number>();
    for (const id of ids) {
      const r = replies.get(id)!;
      this.status.set(id, r.error);
      out.set(id, decodeValue(reg, r.data));
    }
    return out;
  }

  /** Một gói SYNC_WRITE, không có gói trả lời (servo không xác nhận, như LeRobot). */
  async syncWrite(reg: Reg, values: ReadonlyMap<number, number>): Promise<void> {
    if (values.size === 0) throw new BusError('bus.invalid_argument', 'không có giá trị để ghi');
    const s = STS3215_CONTROL_TABLE[reg];
    const params: number[] = [s.address, s.size];
    for (const [id, v] of values) {
      assertWritable(reg, id);
      checkId(id);
      params.push(id, ...encodeValue(reg, v));
    }
    const pkt = encodeInstruction(STS3215.broadcastId, FEETECH_INSTRUCTION.SYNC_WRITE, params);
    await this.attempt(pkt, [], 0);
  }

  /** Byte lỗi trong gói trạng thái gần nhất của servo (kể cả SYNC_READ); chưa có thì `undefined`. */
  lastStatus(id: number): number | undefined {
    return this.status.get(id);
  }

  stats(): BusStats {
    return { ...this.counters };
  }

  /** Lệnh tới một servo, chờ đúng một gói trạng thái; byte lỗi khác 0 thì ném mã tương ứng. */
  private async call(
    id: number,
    instr: number,
    params: number[],
    dataLen: number,
    retries: number | undefined,
  ): Promise<Reply> {
    const pkt = encodeInstruction(id, instr, params);
    const r = (await this.retry(retries, () => this.attempt(pkt, [id], dataLen))).get(id)!;
    this.status.set(id, r.error);
    const code = statusErrorCode(r.error);
    if (code) throw new BusError(code, 'servo báo lỗi', { id, status: r.error });
    return r;
  }

  private async retry<T>(retries: number | undefined, fn: () => Promise<T>): Promise<T> {
    const n = clampRetries(retries ?? this.retries);
    for (let i = 0; ; i++) {
      try {
        return await fn();
      } catch (e) {
        if (i >= n || !(e instanceof BusError) || !RETRYABLE.has(e.code)) throw e;
        this.counters.retries++;
      }
    }
  }

  /** Thời hạn một lần thử khi chờ `replyBytes` byte trả lời. */
  private timeoutFor(replyBytes: number): number {
    return this.fixedTimeout ?? this.byteMs * (replyBytes + 3) + this.latencyMs;
  }

  /**
   * Một lần thử của lệnh thường: chốt dừng khẩn đang bật thì ném `bus.halted` trước khi gửi; lần thử đang dở
   * lúc chốt bật vẫn chạy hết (đường khẩn chờ dây lặng) rồi ném `bus.halted` để bên giữ bus nhả ra.
   */
  private async attempt(
    pkt: Uint8Array,
    ids: readonly number[],
    dataLen: number,
    timeoutMs?: number,
  ): Promise<Map<number, Reply>> {
    this.checkHalted();
    const run = this.attemptRaw(pkt, ids, dataLen, { guarded: true, timeoutMs });
    const done = run.then(
      () => undefined,
      () => undefined,
    );
    this.inflight = done;
    try {
      const r = await run;
      this.checkHalted();
      return r;
    } catch (e) {
      this.checkHalted();
      throw e;
    } finally {
      if (this.inflight === done) this.inflight = null;
    }
  }

  private checkHalted(): void {
    if (this.halted) throw new BusError('bus.halted', 'bus đang dừng khẩn');
  }

  /**
   * Một lần thử: bỏ byte tồn, gửi gói, chờ gói trạng thái của đủ `ids` theo đúng thứ tự. `guarded` (lệnh
   * thường): kiểm chốt dừng khẩn sau mỗi `await` trên đường gửi và ngay trước `write`, để gói của lệnh thường
   * không ra dây sau gói khẩn.
   */
  private async attemptRaw(
    pkt: Uint8Array,
    ids: readonly number[],
    dataLen: number,
    o: AttemptOptions = {},
  ): Promise<Map<number, Reply>> {
    const guarded = o.guarded ?? false;
    const started = this.now();
    if (guarded) this.checkHalted();
    await this.io(() => this.t.discardInput());
    if (guarded) this.checkHalted();
    await this.io(() => {
      if (guarded) this.checkHalted();
      return this.t.write(pkt);
    });
    this.counters.txPackets++;
    const got = o.sink ?? new Map<number, Reply>();
    if (ids.length === 0) return got;
    const want = new Set(ids);
    const deadline = started + (o.timeoutMs ?? this.timeoutFor((6 + dataLen) * ids.length));
    const parser = new StatusParser();
    let foreign = 0;
    const seen = new Map<number, number>();
    while (got.size < ids.length) {
      const left = deadline - this.now();
      const chunk = left > 0 ? await this.io(() => this.t.read(256, left)) : EMPTY;
      if (chunk.length === 0) {
        this.counters.rxErrors++;
        const missing = ids.filter((i) => !got.has(i)).join(',');
        if (foreign > 0)
          throw new BusError('bus.id_mismatch', 'gói trả lời mang ID khác', { missing });
        if (parser.pending > 0 || parser.dropped > 0) {
          throw new BusError('bus.garbage', 'gói trả lời không trọn', { missing });
        }
        throw new BusError('bus.timeout', 'servo không trả lời', { missing });
      }
      for (const p of parser.push(chunk)) {
        if (!p.ok) {
          this.counters.rxErrors++;
          throw new BusError('bus.checksum', 'sai checksum', { id: p.id });
        }
        if (p.id !== ids[got.size]) {
          // servo trả lời theo thứ tự trong gói lệnh (như readRx của SDK): gói lệch thứ tự bị bỏ.
          // ID ngoài danh sách, hoặc một ID xuất hiện hai lần, là dấu hiệu servo trả lời sai ID.
          const n = (seen.get(p.id) ?? 0) + 1;
          seen.set(p.id, n);
          if (!want.has(p.id) || n > 1 || got.has(p.id)) foreign++;
          continue;
        }
        if (p.data.length !== dataLen) {
          this.counters.rxErrors++;
          throw new BusError('bus.garbage', 'độ dài dữ liệu sai', {
            id: p.id,
            length: p.data.length,
          });
        }
        got.set(p.id, { error: p.error, data: p.data });
      }
    }
    this.counters.lastRoundTripMs = this.now() - started;
    return got;
  }

  /** Gọi transport; lỗi có mã `bus.*` (cổng đóng, rút cáp) đổi sang `BusError`, giữ nguyên mã. */
  private async io<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (e) {
      if (e instanceof BusError) throw e;
      const code = (e as { code?: unknown } | null)?.code;
      if (typeof code === 'string' && code.startsWith('bus.')) {
        throw new BusError(code as `bus.${string}`, (e as Error).message);
      }
      throw new BusError('bus.disconnected', e instanceof Error ? e.message : String(e));
    }
  }
}

function clampRetries(n: number): number {
  if (!Number.isInteger(n) || n < 0)
    throw new BusError('bus.invalid_argument', `retries ${n} không hợp lệ`);
  return Math.min(n, MAX_RETRIES);
}

function checkId(id: number): void {
  if (!Number.isInteger(id) || id < 0 || id > STS3215.maxId) {
    throw new BusError('bus.invalid_argument', `ID ${id} ngoài 0…${STS3215.maxId}`, { id });
  }
}
