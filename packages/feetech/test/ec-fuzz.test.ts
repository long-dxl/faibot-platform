// SPDX-License-Identifier: Apache-2.0
// EC.F.1 và EC.F.2: fuzz giao thức servo Feetech, tầng gói (StatusParser, encodeValue, decodeValue,
// encodeInstruction) và tầng bus (StsBus với phản hồi đối kháng sinh ngẫu nhiên). Dùng tooling/ec/fuzz.ts.
import {
  FEETECH_INSTRUCTION,
  STS3215_CONTROL_TABLE,
  type Reg,
  type SerialTransport,
} from '@faibotic/contracts';
import { describe, expect, it, vi } from 'vitest';
import { byCode, ec, fuzzParams, noCrash, noCrashAsync } from '../../../tooling/ec/index.ts';
import { fc } from '../../../tooling/ec/fuzz.ts';
import {
  BusError,
  MAX_RETRIES,
  StsBus,
  decodeValue,
  encodeInstruction,
  encodeValue,
  StatusParser,
  MAX_PACKET_LEN,
} from '../src/index.ts';

// Mỗi đích 10.000 ca: trên máy chậm vượt hạn 5 s mặc định.
vi.setConfig({ testTimeout: 30_000 });

const REGS = Object.keys(STS3215_CONTROL_TABLE) as Reg[];
const acceptBus = byCode('bus.');

const bytes = (max: number) => fc.uint8Array({ minLength: 0, maxLength: max });

/** Gói trạng thái "gần hợp lệ": đúng khung nhưng ID, độ dài, byte lỗi, dữ liệu và checksum có thể sai. */
const statusLike = fc
  .record({
    id: fc.oneof(fc.integer({ min: 0, max: 8 }), fc.integer({ min: 0, max: 255 })),
    error: fc.oneof(fc.constant(0), fc.integer({ min: 0, max: 255 })),
    data: bytes(8),
    lenDelta: fc.oneof(fc.constant(0), fc.constant(0), fc.integer({ min: -3, max: 3 })),
    badSum: fc.boolean(),
  })
  .map(({ id, error, data, lenDelta, badSum }) => {
    const p = [0xff, 0xff, id, data.length + 2 + lenDelta, error, ...data, 0];
    let s = 0;
    for (let i = 2; i < p.length - 1; i++) s += p[i]!;
    p[p.length - 1] = (~s & 0xff) ^ (badSum ? 1 : 0);
    return Uint8Array.from(p);
  });

/** Một đoạn đọc về từ dây: rác, gói gần hợp lệ, hoặc gói đã cắt. */
const chunk = fc.oneof(
  { weight: 3, arbitrary: bytes(64) },
  { weight: 5, arbitrary: statusLike },
  {
    weight: 2,
    arbitrary: statusLike.chain((p) => fc.nat({ max: p.length }).map((n) => p.slice(0, n))),
  },
  { weight: 1, arbitrary: fc.constant(Uint8Array.from([0xff, 0xff, 0xff, 0xff, 0xff])) },
);

describe('EC.F.1 (fuzz tầng gói servo)', () => {
  it(
    ec(
      'EC.F.1',
      'StatusParser: 10.000 luồng byte ngẫu nhiên, không ném lỗi, bảo toàn byte, bộ đệm có hạn',
    ),
    () => {
      fc.assert(
        fc.property(fc.array(chunk, { maxLength: 12 }), (chunks) => {
          const p = new StatusParser();
          let fed = 0;
          let used = 0;
          for (const c of chunks) {
            fed += c.length;
            const out = noCrash(
              () => p.push(c),
              () => false,
            );
            if (!out.ok) return;
            for (const pkt of out.value) {
              used += pkt.data.length + 6;
              expect(pkt.id).toBeLessThanOrEqual(0xfd);
              expect(pkt.error).toBeLessThanOrEqual(0x7f);
              expect(pkt.data.length + 2).toBeLessThanOrEqual(MAX_PACKET_LEN);
              expect(typeof pkt.ok).toBe('boolean');
            }
            expect(p.pending).toBeLessThanOrEqual(MAX_PACKET_LEN + 4);
          }
          // mọi byte vào hoặc thành gói, hoặc bị bỏ, hoặc còn chờ
          expect(p.dropped + p.pending + used).toBe(fed);
        }),
        fuzzParams('EC.F.1'),
      );
    },
  );

  it(
    ec(
      'EC.F.1',
      'gói hợp lệ chia đoạn bất kỳ ra đúng một gói; lật một byte thì không ra gói sai ID/dữ liệu mà ok=true',
    ),
    () => {
      fc.assert(
        fc.property(
          fc.integer({ min: 0, max: 0xfd }),
          fc.integer({ min: 0, max: 0x7f }),
          bytes(30),
          fc.array(fc.nat({ max: 40 }), { maxLength: 6 }),
          fc.nat(),
          fc.integer({ min: 1, max: 255 }),
          (id, error, data, cuts, flipAt, flipBy) => {
            const good = encodeInstruction(id, error, Array.from(data));
            // encodeInstruction đặt `error` ở vị trí INSTR: chính là khung gói trạng thái
            const parse = (wire: Uint8Array, splits: number[]) => {
              const p = new StatusParser();
              const got = [];
              let at = 0;
              for (const n of [...splits, wire.length]) {
                const to = Math.min(wire.length, Math.max(at, n));
                got.push(...p.push(wire.subarray(at, to)));
                at = to;
              }
              return got;
            };
            const ok = parse(good, cuts);
            expect(ok).toHaveLength(1);
            expect(ok[0]).toMatchObject({ id, error, ok: true });
            expect(Array.from(ok[0]!.data)).toEqual(Array.from(data));
            // lật một byte: không bao giờ ra gói ok=true khác gói gốc
            const bad = good.slice();
            const i = flipAt % bad.length;
            bad[i] = bad[i]! ^ flipBy;
            for (const pkt of parse(bad, cuts)) {
              if (pkt.ok) {
                // checksum cộng bù 1 chỉ bỏ sót khi sửa hai byte; một byte lệch thì phải bị đánh dấu hỏng,
                // trừ khi khung đã dịch sang một gói con khác (chứa ít nhất một byte khác gói gốc)
                expect(
                  pkt.id === id &&
                    pkt.error === error &&
                    Buffer.from(pkt.data).equals(Buffer.from(data)),
                ).toBe(false);
              }
            }
          },
        ),
        fuzzParams('EC.F.1', 0.5),
      );
    },
  );

  it(
    ec(
      'EC.F.1',
      'encodeValue / decodeValue: số bất kỳ ra giá trị khứ hồi hoặc bus.value_out_of_range',
    ),
    () => {
      const num = fc.oneof(
        fc.integer({ min: -70000, max: 70000 }),
        fc.double({ noNaN: false }),
        fc.constantFrom(
          NaN,
          Infinity,
          -Infinity,
          -0,
          0.9,
          -0.9,
          32767,
          32768,
          65535,
          65536,
          2 ** 53,
        ),
      );
      fc.assert(
        fc.property(fc.constantFrom(...REGS), num, (reg, v) => {
          const out = noCrash(() => encodeValue(reg, v), acceptBus);
          if (!out.ok) {
            expect((out.error as BusError).code).toBe('bus.value_out_of_range');
            return;
          }
          expect(out.value).toHaveLength(STS3215_CONTROL_TABLE[reg].size);
          for (const b of out.value) expect(b >= 0 && b <= 255 && Number.isInteger(b)).toBe(true);
          expect(decodeValue(reg, out.value) === Math.trunc(v)).toBe(true);
        }),
        fuzzParams('EC.F.1'),
      );
    },
  );

  it(
    ec(
      'EC.F.1',
      'decodeValue: byte bất kỳ ra số nguyên hữu hạn; encodeInstruction dài quá ra bus.invalid_argument',
    ),
    () => {
      fc.assert(
        fc.property(
          fc.constantFrom(...REGS),
          fc.uint8Array({ minLength: 2, maxLength: 2 }),
          fc.integer({ min: 0, max: 255 }),
          fc.integer({ min: 0, max: 255 }),
          fc.integer({ min: 0, max: 300 }),
          (reg, b, id, instr, n) => {
            expect(Number.isSafeInteger(decodeValue(reg, b))).toBe(true);
            const out = noCrash(
              () => encodeInstruction(id, instr, new Array<number>(n).fill(7)),
              acceptBus,
            );
            if (out.ok) expect(out.value.length).toBe(n + 6);
            else expect((out.error as BusError).code).toBe('bus.invalid_argument');
            expect(n + 6 > MAX_PACKET_LEN).toBe(!out.ok);
          },
        ),
        fuzzParams('EC.F.1'),
      );
    },
  );
});

/** Transport đối kháng: mọi lần `read` trả về chuỗi đoạn byte đã sinh sẵn; đồng hồ ảo chạy theo thời hạn. */
class AdversarialTransport implements SerialTransport {
  readonly kind = 'fake' as const;
  clock = 0;
  writes = 0;
  private queue: Uint8Array[] = [];
  constructor(private script: Uint8Array[]) {}
  load(script: Uint8Array[]): void {
    this.script = script;
  }
  open(): Promise<void> {
    return Promise.resolve();
  }
  write(): Promise<void> {
    this.writes++;
    this.queue = [...this.script];
    return Promise.resolve();
  }
  read(maxBytes: number, timeoutMs: number): Promise<Uint8Array> {
    const next = this.queue.shift();
    if (next === undefined || next.length === 0) {
      this.clock += Math.max(0, timeoutMs);
      return Promise.resolve(new Uint8Array(0));
    }
    const part = next.subarray(0, maxBytes);
    if (next.length > maxBytes) this.queue.unshift(next.subarray(maxBytes));
    this.clock += Math.min(Math.max(0, timeoutMs), part.length * 0.01);
    return Promise.resolve(part);
  }
  discardInput(): Promise<void> {
    this.queue = [];
    return Promise.resolve();
  }
  close(): Promise<void> {
    return Promise.resolve();
  }
}

type Cmd =
  | { k: 'read'; reg: Reg; id: number }
  | { k: 'write'; reg: Reg; id: number; v: number }
  | { k: 'syncRead'; reg: Reg; ids: number[] }
  | { k: 'syncWrite'; reg: Reg; vals: [number, number][] }
  | { k: 'ping'; id: number };

const idArb = fc.oneof(
  { weight: 8, arbitrary: fc.integer({ min: 1, max: 6 }) },
  fc.integer({ min: -2, max: 300 }),
);
const regArb = fc.constantFrom(...REGS);
const valArb = fc.oneof(
  fc.integer({ min: 0, max: 4095 }),
  fc.integer({ min: -70000, max: 70000 }),
  fc.constantFrom(NaN, Infinity),
);
const cmdArb: fc.Arbitrary<Cmd> = fc.oneof(
  fc.record({ k: fc.constant('read' as const), reg: regArb, id: idArb }),
  fc.record({ k: fc.constant('write' as const), reg: regArb, id: idArb, v: valArb }),
  fc.record({
    k: fc.constant('syncRead' as const),
    reg: regArb,
    ids: fc.array(idArb, { maxLength: 7 }),
  }),
  fc.record({
    k: fc.constant('syncWrite' as const),
    reg: regArb,
    vals: fc.array(fc.tuple(idArb, valArb), { maxLength: 7 }),
  }),
  fc.record({ k: fc.constant('ping' as const), id: idArb }),
);

/** Thời hạn một lần thử với `n` byte trả lời mỗi servo, như StsBus (baud 1.000.000: 0,01 ms mỗi byte). */
const attemptMs = (replyBytes: number) => 0.01 * (replyBytes + 3) + 50;

describe('EC.F.2 (fuzz tầng bus: phản hồi đối kháng)', () => {
  it(
    ec(
      'EC.F.2',
      'StsBus: 10.000 lệnh với phản hồi sinh ngẫu nhiên, lỗi luôn BusError bus.*, trong hạn, retry ≤ giới hạn',
    ),
    async () => {
      await fc.assert(
        fc.asyncProperty(
          cmdArb,
          fc.array(chunk, { maxLength: 8 }),
          fc.integer({ min: 0, max: MAX_RETRIES }),
          async (cmd, script, retries) => {
            const t = new AdversarialTransport(script);
            const bus = new StsBus(t, { retries, now: () => t.clock });
            const t0 = t.clock;
            const run = async (): Promise<unknown> => {
              switch (cmd.k) {
                case 'read':
                  return bus.read(cmd.reg, cmd.id);
                case 'write':
                  return bus.write(cmd.reg, cmd.id, cmd.v);
                case 'syncRead':
                  return bus.syncRead(cmd.reg, cmd.ids);
                case 'syncWrite':
                  return bus.syncWrite(cmd.reg, new Map(cmd.vals));
                case 'ping':
                  return bus.ping(cmd.id);
              }
            };
            const out = await noCrashAsync(run, (e) => e instanceof BusError && acceptBus(e));
            const n = cmd.k === 'syncRead' ? cmd.ids.length : 1;
            const size =
              cmd.k === 'syncRead' || cmd.k === 'read' ? STS3215_CONTROL_TABLE[cmd.reg].size : 2;
            // ping gồm PING (không thử lại) rồi đọc Model_Number: tối đa hai lệnh
            const cmds = cmd.k === 'ping' ? 2 : 1;
            const elapsed = t.clock - t0;
            expect(elapsed).toBeLessThanOrEqual(
              cmds * (retries + 1) * attemptMs((6 + size) * n) + 1e-6,
            );
            expect(t.writes).toBeLessThanOrEqual(cmds * (retries + 1));
            expect(bus.stats().retries).toBeLessThanOrEqual(cmds * retries);
            if (out.ok && cmd.k === 'read') expect(Number.isSafeInteger(out.value)).toBe(true);
            if (out.ok && cmd.k === 'syncRead') {
              for (const v of (out.value as Map<number, number>).values())
                expect(Number.isSafeInteger(v)).toBe(true);
            }
          },
        ),
        fuzzParams('EC.F.2'),
      );
    },
    30_000,
  );

  it(
    ec(
      'EC.F.2',
      'đường khẩn emergencyTorqueOff với phản hồi ngẫu nhiên: không ném, báo cáo hợp lệ',
    ),
    async () => {
      await fc.assert(
        fc.asyncProperty(
          fc.array(chunk, { maxLength: 8 }),
          fc.integer({ min: 1, max: 6 }),
          async (script, n) => {
            const t = new AdversarialTransport(script);
            const bus = new StsBus(t, {
              now: () => t.clock,
              sleep: (ms) => {
                t.clock += ms;
                return Promise.resolve();
              },
            });
            const ids = Array.from({ length: n }, (_, i) => i + 1);
            const rep = await bus.emergencyTorqueOff(ids);
            for (const id of [...rep.stillOn, ...rep.silent]) expect(ids).toContain(id);
            expect(typeof rep.sent).toBe('boolean');
            expect(bus.isHalted).toBe(true);
            await expect(bus.read('Present_Position', 1)).rejects.toMatchObject({
              code: 'bus.halted',
            });
            expect(FEETECH_INSTRUCTION.READ).toBeDefined();
          },
        ),
        fuzzParams('EC.F.2'),
      );
    },
    30_000,
  );
});
