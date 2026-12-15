// SPDX-License-Identifier: Apache-2.0
// VirtualStsBus: bus Feetech ảo gồm nhiều servo STS3215, nói đúng giao thức ở mức byte.
// Cài `SerialPeer` (C1) theo cấu trúc, nên `FakeSerialTransport` của @faibotic/transport nối vào được
// mà hai gói không import nhau. Lệnh: PING, READ, WRITE, REG_WRITE, ACTION, SYNC_READ, SYNC_WRITE.
// Lỗi giả: theo luật (`faults`), tình trạng servo (`setCondition`), rút USB (`unplug`), trùng ID (hai servo
// cùng ID trong `ids`: hai gói trả lời đè nhau trên dây), chia đoạn khi đọc (`chunking`).
import { ManualClock, type Clock } from '../clock.ts';
import { mulberry32 } from '../tabletop/scene.ts';
import { FaultInjector, type FaultEvent, type FaultRule } from './faults.ts';
import { BROADCAST_ID, buildPacket, INST, PacketParser } from './protocol.ts';
import { VirtualServo, type ServoDynamicsOptions, type VirtualServoOptions } from './servo.ts';

/**
 * Bit lỗi servo ảo trả khi host ghi vào thanh ghi chỉ-đọc hoặc địa chỉ ngoài bảng.
 * Bảng bit lỗi của SDK không có bit cho trường hợp này; chọn bit 6 (0x40, chưa dùng, SDK vẫn nhận
 * vì ≤ 0x7F). Hằng này chỉ thuộc bus ảo: driver chặn ghi chỉ-đọc ở phía host (`bus.register_read_only`), không rẽ nhánh theo bit này. Cách servo thật phản ứng là (ước lượng, chưa đo), kiểm trên kit ở GĐ7.
 */
export const VBUS_ERRBIT_ACCESS = 0x40;

/** Tình trạng lỗi giả của một servo: điện áp thấp, quá nhiệt, kẹt khớp. */
export type ServoCondition = 'low_voltage' | 'overheat' | 'stall';

/** Ném từ mọi phương thức `SerialPeer` sau khi rút USB ảo; transport đổi sang lỗi `bus.disconnected`. */
export class PeerDisconnectedError extends Error {
  readonly code = 'bus.disconnected' as const;
  constructor() {
    super('thiết bị ảo đã bị rút');
    this.name = 'PeerDisconnectedError';
  }
}

/** Một gói lệnh bus ảo vừa nhận (đúng checksum), báo cho `onRequest` trước khi xử lý. */
export interface VbusRequest {
  readonly id: number;
  readonly instruction: number;
  readonly params: Uint8Array;
  readonly atMs: number;
}

/** Chia gói trả lời thành nhiều đoạn, mô phỏng WebSerial trả dữ liệu theo từng mẩu. */
export interface ChunkingOptions {
  /** Số đoạn tối thiểu mỗi gói (mặc định 2). */
  readonly minPieces?: number;
  /** Số đoạn tối đa mỗi gói (mặc định 3). */
  readonly maxPieces?: number;
}

/** Tuỳ chọn tạo bus ảo. */
export interface VirtualStsBusOptions {
  /** ID các servo trên bus, mặc định 1–6 (SO-101). */
  readonly ids?: readonly number[];
  /** Seed cho RNG (chia đoạn, lỗi giả theo xác suất). Mặc định 1. */
  readonly seed?: number;
  /** Đồng hồ; mặc định đồng hồ giả bắt đầu từ 0. */
  readonly clock?: Clock;
  /** Baud của bus, để tính thời gian truyền (10 bit mỗi byte). Mặc định 1.000.000. */
  readonly baudRate?: number;
  /** Bật chia đoạn khi đọc. */
  readonly chunking?: boolean | ChunkingOptions;
  /** Lỗi giả theo kịch bản. */
  readonly faults?: readonly FaultRule[];
  /** Tham số động học cho mọi servo. */
  readonly dynamics?: ServoDynamicsOptions;
  /** Gọi với mỗi gói lệnh hợp lệ trước khi servo xử lý (kịch bản thao tác của người dùng, log QA). */
  readonly onRequest?: (req: VbusRequest, bus: VirtualStsBus) => void;
  /** Trạng thái đầu riêng của từng servo theo ID (vị trí cơ học, chặn cơ khí, điện áp...). */
  readonly servo?: (id: number) => Omit<VirtualServoOptions, 'id'>;
  /**
   * `'wire'` (mặc định): gói trả lời sẵn sàng sau trễ trả lời (Return_Delay_Time) và thời gian truyền theo
   * baud. `'instant'`: sẵn sàng ngay khi lệnh tới (twin chạy bằng đồng hồ thật trong worker, khỏi phải chờ
   * `setTimeout` dưới 1 ms cho từng gói); thứ tự byte không đổi.
   */
  readonly timing?: 'wire' | 'instant';
  /** Giữ tối đa chừng này dòng gần nhất trong `wire` và `received` (phiên dài); mặc định không giới hạn. */
  readonly wireLimit?: number;
  /**
   * Va gói trên bus bán song công: gói lệnh tới lúc servo đang trả lời (trước khi dây trả lời rảnh) thì mất,
   * không servo nào xử lý. Mặc định tắt.
   */
  readonly collisions?: boolean;
  /** Lỗi giả phía nhận: trả `true` thì gói lệnh (đúng checksum) bị nuốt, không servo nào xử lý. */
  readonly dropRequest?: (req: VbusRequest) => boolean;
}

/** Một gói lệnh đúng khung bus ảo đã nhận; `lost` khác `null` khi gói không được xử lý. */
export interface ReceivedRecord extends VbusRequest {
  readonly lost: 'collision' | 'dropped' | null;
}

interface Segment {
  readyAt: number;
  bytes: Uint8Array;
}

/** Một dòng nhật ký byte trên dây (để kiểm tất định và ghi log QA). */
export interface WireRecord {
  readonly dir: 'host->bus' | 'bus->host';
  readonly atMs: number;
  readonly bytes: readonly number[];
}

/** Bus STS3215 ảo. */
export class VirtualStsBus {
  readonly clock: Clock;
  readonly servos: VirtualServo[];
  /** Số gói lệnh host gửi bị sai checksum (servo bỏ qua, không trả lời). */
  corruptedRequests = 0;
  readonly wire: WireRecord[] = [];
  /** Nhật ký gói lệnh đã nhận (đúng checksum), theo thứ tự tới. */
  readonly received: ReceivedRecord[] = [];
  private readonly parser = new PacketParser();
  private readonly rng: () => number;
  private readonly faults: FaultInjector;
  private readonly byteMs: number;
  private readonly chunk: Required<ChunkingOptions> | null;
  private readonly onRequest: VirtualStsBusOptions['onRequest'];
  private readonly regWrite = new Map<VirtualServo, { address: number; data: Uint8Array }>();
  private out: Segment[] = [];
  /** Thời điểm dây trả lời rảnh (các servo trả lời nối tiếp trên cùng dây). */
  private busyUntil = -Infinity;
  private unplugged = false;
  private readonly instant: boolean;
  private readonly wireLimit: number;
  private readonly collisions: boolean;
  private readonly dropRequest: VirtualStsBusOptions['dropRequest'];

  constructor(o: VirtualStsBusOptions = {}) {
    this.clock = o.clock ?? new ManualClock();
    this.rng = mulberry32(o.seed ?? 1);
    this.faults = new FaultInjector(o.faults ?? [], this.rng);
    this.byteMs = 10_000 / (o.baudRate ?? 1_000_000);
    this.onRequest = o.onRequest;
    this.instant = o.timing === 'instant';
    this.wireLimit = Math.max(1, o.wireLimit ?? Infinity);
    this.collisions = o.collisions ?? false;
    this.dropRequest = o.dropRequest;
    const c = o.chunking;
    this.chunk =
      c === undefined || c === false
        ? null
        : {
            minPieces: (c === true ? undefined : c.minPieces) ?? 2,
            maxPieces: (c === true ? undefined : c.maxPieces) ?? 3,
          };
    const t = this.clock.now();
    this.servos = (o.ids ?? [1, 2, 3, 4, 5, 6]).map((id) => {
      const s = new VirtualServo({ ...o.dynamics, ...o.servo?.(id), id });
      s.update(t);
      return s;
    });
  }

  /** Lỗi giả đã xảy ra. */
  get faultLog(): readonly FaultEvent[] {
    return this.faults.log;
  }

  /** Số byte rác host gửi mà bus đã bỏ khi tìm header. */
  get garbageBytes(): number {
    return this.parser.garbageBytes;
  }

  /** Còn byte trả lời đang chờ gửi cho host (kể cả chưa tới giờ). */
  get hasPending(): boolean {
    return this.out.length > 0;
  }

  /** `true` sau khi `unplug`. */
  get isUnplugged(): boolean {
    return this.unplugged;
  }

  /** Servo theo ID (đã cập nhật động học tới hiện tại); không có thì `undefined`. */
  servo(id: number): VirtualServo | undefined {
    const s = this.servos.find((x) => x.id === id);
    s?.update(this.clock.now());
    return s;
  }

  /**
   * Bật/tắt một tình trạng lỗi giả của servo. `low_voltage`: Present_Voltage 4,5 V và bit VOLTAGE;
   * `overheat`: Present_Temperature 80 °C và bit OVERHEAT; `stall`: khớp không quay và bit OVERLOAD.
   */
  setCondition(id: number, cond: ServoCondition, on = true): void {
    const s = this.servo(id);
    if (!s) throw new RangeError(`không có servo ${id}`);
    const bit = { low_voltage: 1, overheat: 4, stall: 32 }[cond];
    s.statusBits = on ? s.statusBits | bit : s.statusBits & ~bit;
    if (cond === 'low_voltage') s.setSensors({ voltage: on ? 45 : 120 });
    if (cond === 'overheat') s.setSensors({ temperature: on ? 80 : 30 });
    if (cond === 'stall') s.stalled = on;
  }

  /** Rút USB ảo: byte đang chờ mất hết, mọi lần gọi sau đó ném `PeerDisconnectedError`. */
  unplug(): void {
    this.unplugged = true;
    this.out = [];
  }

  /** Cắm lại sau `unplug` (servo giữ nguyên thanh ghi). */
  replug(): void {
    this.unplugged = false;
  }

  /** Tắt rồi bật nguồn mọi servo (`VirtualServo.powerCycle`); byte đang chờ mất hết. */
  powerCycle(): void {
    const t = this.clock.now();
    this.out = [];
    this.regWrite.clear();
    for (const s of this.servos) {
      s.update(t);
      s.powerCycle();
    }
  }

  private log(r: WireRecord): void {
    this.wire.push(r);
    if (this.wire.length > 2 * this.wireLimit)
      this.wire.splice(0, this.wire.length - this.wireLimit);
  }

  // ---------- SerialPeer ----------

  now(): number {
    return this.clock.now();
  }

  hostWrite(bytes: Uint8Array): void {
    this.assertPlugged();
    const t0 = this.clock.now();
    this.log({ dir: 'host->bus', atMs: t0, bytes: [...bytes] });
    let t = t0;
    for (const p of this.parser.push(bytes)) {
      const begin = t;
      if (!this.instant) t += p.raw.length * this.byteMs;
      if (!p.ok) {
        this.corruptedRequests++;
        continue;
      }
      const req: VbusRequest = { id: p.id, instruction: p.head, params: p.params, atMs: t };
      const lost =
        this.collisions && begin < this.busyUntil
          ? 'collision'
          : this.dropRequest?.(req)
            ? 'dropped'
            : null;
      this.received.push({ ...req, lost });
      if (this.received.length > 2 * this.wireLimit) {
        this.received.splice(0, this.received.length - this.wireLimit);
      }
      if (lost) continue;
      this.onRequest?.(req, this);
      this.handle(p.id, p.head, p.params, t);
    }
  }

  hostRead(maxBytes: number): Uint8Array {
    this.assertPlugged();
    if (maxBytes <= 0) return new Uint8Array(0);
    const now = this.clock.now();
    const parts: Uint8Array[] = [];
    let n = 0;
    while (n < maxBytes) {
      const seg = this.out[0];
      if (!seg || seg.readyAt > now) break;
      const take = Math.min(maxBytes - n, seg.bytes.length);
      parts.push(seg.bytes.subarray(0, take));
      n += take;
      if (take === seg.bytes.length) this.out.shift();
      else seg.bytes = seg.bytes.subarray(take);
      if (this.chunk) break; // chia đoạn: mỗi lần đọc trả tối đa một đoạn
    }
    const res = new Uint8Array(n);
    let o = 0;
    for (const p of parts) {
      res.set(p, o);
      o += p.length;
    }
    if (n > 0) this.log({ dir: 'bus->host', atMs: now, bytes: [...res] });
    return res;
  }

  hostDiscard(): void {
    this.assertPlugged();
    const now = this.clock.now();
    this.out = this.out.filter((s) => s.readyAt > now);
  }

  async waitReadable(ms: number): Promise<void> {
    this.assertPlugged();
    const now = this.clock.now();
    const first = this.out[0];
    if (first && first.readyAt <= now) return;
    const until = Math.min(now + Math.max(0, ms), first ? first.readyAt : Infinity);
    await this.clock.sleep(until - now);
    this.assertPlugged();
  }

  // ---------- xử lý lệnh ----------

  private assertPlugged(): void {
    if (this.unplugged) throw new PeerDisconnectedError();
  }

  private handle(id: number, instr: number, params: Uint8Array, t: number): void {
    if (instr === INST.SYNC_READ) {
      if (id !== BROADCAST_ID || params.length < 2) return;
      const [address, length] = [params[0]!, params[1]!];
      for (const target of params.subarray(2)) {
        const replies = this.matching(target, t).map((s) => {
          const data = s.readBytes(address, length);
          return data
            ? { s, error: 0, data }
            : { s, error: VBUS_ERRBIT_ACCESS, data: new Uint8Array(0) };
        });
        this.respond(target, instr, replies, t);
      }
      return;
    }
    if (instr === INST.SYNC_WRITE) {
      if (id !== BROADCAST_ID || params.length < 2) return;
      const [address, length] = [params[0]!, params[1]!];
      for (let k = 2; k + length < params.length; k += length + 1) {
        const data = params.subarray(k + 1, k + 1 + length);
        if (data.length !== length) break;
        for (const s of this.matching(params[k]!, t)) {
          s.writeBytes(address, data);
          s.refresh();
        }
      }
      return;
    }
    const targets = id === BROADCAST_ID ? this.servos : this.matching(id, t);
    const replies: Reply[] = [];
    for (const s of targets) {
      s.update(t);
      const reply = this.execute(s, instr, params);
      s.refresh();
      if (reply !== null) replies.push({ s, ...reply });
    }
    if (id !== BROADCAST_ID) {
      this.respond(id, instr, replies, t);
    } else if (instr === INST.PING) {
      // ping quảng bá: mọi servo trả lời, lần lượt theo ID
      for (const r of [...replies].sort((a, b) => a.s.id - b.s.id))
        this.respond(r.s.id, instr, [r], t);
    }
  }

  private matching(id: number, t: number): VirtualServo[] {
    const out = this.servos.filter((s) => s.id === id);
    for (const s of out) s.update(t);
    return out;
  }

  private execute(
    s: VirtualServo,
    instr: number,
    params: Uint8Array,
  ): { error: number; data: Uint8Array } | null {
    const level = s.getRaw('Response_Status_Level');
    const none = new Uint8Array(0);
    switch (instr) {
      case INST.PING:
        return { error: 0, data: none };
      case INST.READ: {
        if (params.length !== 2) return null;
        const data = s.readBytes(params[0]!, params[1]!);
        return data ? { error: 0, data } : { error: VBUS_ERRBIT_ACCESS, data: none };
      }
      case INST.WRITE: {
        if (params.length < 2) return null;
        const ok = s.writeBytes(params[0]!, params.subarray(1));
        if (level === 0) return null;
        return { error: ok ? 0 : VBUS_ERRBIT_ACCESS, data: none };
      }
      case INST.REG_WRITE: {
        if (params.length < 2) return null;
        this.regWrite.set(s, { address: params[0]!, data: params.slice(1) });
        if (level === 0) return null;
        return { error: 0, data: none };
      }
      case INST.ACTION: {
        const w = this.regWrite.get(s);
        if (w) {
          s.writeBytes(w.address, w.data);
          this.regWrite.delete(s);
        }
        return level === 0 ? null : { error: 0, data: none };
      }
      default:
        return null;
    }
  }

  /** Lên lịch gói trả lời cho `id`; nhiều servo cùng ID thì các gói đè nhau trên dây (AND từng byte). */
  private respond(id: number, instr: number, replies: readonly Reply[], t: number): void {
    if (replies.length === 0) return;
    const packets = replies.map((r) => buildPacket(r.s.id, r.error | r.s.statusBits, r.data));
    let pkt = packets[0]!;
    if (packets.length > 1) {
      const len = Math.max(...packets.map((p) => p.length));
      pkt = new Uint8Array(len).fill(0xff);
      for (const p of packets) p.forEach((b, i) => (pkt[i] = pkt[i]! & b));
    }
    const fault = this.faults.pick(id, instr, t);
    let extra = 0;
    switch (fault?.kind) {
      case 'drop':
        return;
      case 'checksum':
        pkt[pkt.length - 1] = (pkt[pkt.length - 1]! + 1) & 0xff;
        break;
      case 'id_mismatch':
        pkt = buildPacket(id >= 0xfc ? 1 : id + 1, pkt[4]!, pkt.subarray(5, pkt.length - 1));
        break;
      case 'truncate':
        pkt = pkt.slice(0, Math.ceil(pkt.length / 2));
        break;
      case 'garbage': {
        const junk = Array.from({ length: fault.amount ?? 3 }, () => Math.floor(this.rng() * 255));
        pkt = Uint8Array.from([...junk, ...pkt]);
        break;
      }
      case 'delay':
        extra = this.rng() * (fault.amount ?? 5);
        break;
      default:
        break;
    }
    const delay = this.instant ? 0 : replies[0]!.s.getRaw('Return_Delay_Time') * 0.002;
    const byteMs = this.instant ? 0 : this.byteMs;
    const start = Math.max(t + delay + extra, this.busyUntil);
    this.busyUntil = start + pkt.length * byteMs;
    for (const piece of this.split(pkt)) {
      this.out.push({ readyAt: start + piece.end * byteMs, bytes: piece.bytes });
    }
  }

  private split(pkt: Uint8Array): { bytes: Uint8Array; end: number }[] {
    if (!this.chunk) return [{ bytes: pkt, end: pkt.length }];
    const { minPieces, maxPieces } = this.chunk;
    const want = minPieces + Math.floor(this.rng() * (maxPieces - minPieces + 1));
    const pieces = Math.max(1, Math.min(want, pkt.length));
    const cuts = new Set<number>();
    while (cuts.size < pieces - 1) cuts.add(1 + Math.floor(this.rng() * (pkt.length - 1)));
    const bounds = [0, ...[...cuts].sort((a, b) => a - b), pkt.length];
    const out: { bytes: Uint8Array; end: number }[] = [];
    for (let i = 0; i + 1 < bounds.length; i++) {
      out.push({ bytes: pkt.slice(bounds[i], bounds[i + 1]), end: bounds[i + 1]! });
    }
    return out;
  }
}

interface Reply {
  readonly s: VirtualServo;
  readonly error: number;
  readonly data: Uint8Array;
}
