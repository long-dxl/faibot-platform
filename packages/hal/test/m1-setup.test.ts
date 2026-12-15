// SPDX-License-Identifier: Apache-2.0
// Dựng M1 trên VirtualStsBus cho test, và đọc lại các gói ghi trên bus ảo. Mặc định dựng bản ghép đôi P-A (lịch sử,
// `paired`) trên một bus `main` (`busMode: 'bench'`), để các test giám sát cặp vẫn chạy; P-L ba bus như robot v0.5 có
// `setupSplit` và test riêng (m1-v05.test.ts). File mang
// đuôi .test.ts vì luật ranh giới chỉ cho hal nhập sim và transport trong file test; có test riêng cho bộ tách gói.
import type { ArmPlugin } from '@faibotic/contracts';
import { VirtualStsBus, type ReceivedRecord, type VirtualStsBusOptions } from '@faibotic/sim';
import { FakeSerialTransport } from '@faibotic/transport';
import { describe, expect, it } from 'vitest';
import {
  createM1Plugin,
  defaultM1Calibration,
  M1_POSES,
  m1Servos,
  toRaw,
  type M1ArmDevice,
  type M1Calibration,
  type M1Options,
} from '../src/plugins/m1/index.ts';

export const RAD = Math.PI / 180;
export const INST = { WRITE: 0x03, REG_WRITE: 0x04, SYNC_READ: 0x82, SYNC_WRITE: 0x83 } as const;
export const ADDR = {
  Torque_Enable: 40,
  Goal_Position: 42,
  Goal_Velocity: 46,
  Torque_Limit: 48,
  Lock: 55,
  Present_Position: 56,
  Present_Load: 60,
} as const;
export const BROADCAST = 0xfe;
/** Bảng servo của bản P-A (22 servo: 18 của P-L và 4 servo B ID 17–20). */
export const M1_SERVOS = m1Servos(true);
/** Plugin bản P-A trên một bus. */
export const PA = { paired: true, busMode: 'bench' } as const;
export const ALL_IDS = M1_SERVOS.map((s) => s.id);

/** Quy đổi mặc định của SDK (bản P-A, có servo B). */
export const CAL = defaultM1Calibration(true);

/** Tư thế đầu (SI): tư thế gốc của joints.json, cổ tay 0; lift 0,05 m (raw 2173, trong 0–4095 mà servo ảo giữ được). */
export const START: Readonly<Record<string, number>> = {
  ...M1_POSES['home']!,
  left_wrist_flex: 0,
  right_wrist_flex: 0,
  lift: 0.05,
};

/** Bus ảo có thêm móc chạy SAU khi một gói đã được xử lý (servo bỏ qua lệnh, giả lỗi sau ghi). */
export class HookBus extends VirtualStsBus {
  after: ((r: ReceivedRecord, bus: VirtualStsBus) => void) | null = null;
  override hostWrite(bytes: Uint8Array): void {
    const n = this.received.length;
    super.hostWrite(bytes);
    if (!this.after) return;
    for (const r of this.received.slice(n)) if (!r.lost) this.after(r, this);
  }
}

export interface SetupOptions {
  readonly bus?: Partial<VirtualStsBusOptions>;
  readonly plugin?: M1Options;
  /** Tư thế (SI) theo khớp; mặc định `START`. */
  readonly pose?: Readonly<Record<string, number>>;
  /** Quy đổi thật của servo trên bus ảo (độ lệch lắp ráp); mặc định `CAL`. */
  readonly truth?: M1Calibration;
  /** `null`: thiết bị chưa có calibration. Mặc định `CAL`. */
  readonly calibration?: M1Calibration | null;
}

export async function setup(o: SetupOptions = {}) {
  const pose = o.pose ?? START;
  const truth = o.truth ?? CAL;
  const vbus = new HookBus({
    ...o.bus,
    ids: M1_SERVOS.map((s) => s.id),
    servo: (id) => {
      const s = M1_SERVOS.find((x) => x.id === id)!;
      if (s.role === 'wheel') return { actual: 2048 };
      return { actual: toRaw(truth[s.name]!, pose[s.joint!]!) };
    },
  });
  const t = new FakeSerialTransport(vbus);
  await t.open({ baudRate: 1_000_000 });
  const calibration = o.calibration === undefined ? CAL : o.calibration;
  const plugin: ArmPlugin = createM1Plugin({
    ...PA,
    ...o.plugin,
    ...(calibration ? { calibration } : {}),
    clock: { now: () => vbus.now(), sleep: (ms) => vbus.clock.sleep(ms) },
  });
  const dev = (await plugin.connect({ transports: { main: t } })) as M1ArmDevice;
  const id = (name: string) => M1_SERVOS.find((s) => s.name === name)!.id;
  const servo = (name: string) => vbus.servo(id(name))!;
  return { vbus, plugin, dev, servo, id, transport: t };
}

/** Một lần ghi vào bộ nhớ một servo: ID (0xFE là quảng bá), địa chỉ đầu, các byte, chỉ số gói. */
export interface WriteHit {
  readonly id: number;
  readonly address: number;
  readonly data: readonly number[];
  readonly instruction: number;
  readonly index: number;
}

/** Tách các gói WRITE, REG_WRITE, SYNC_WRITE đã tới bus (bỏ gói bị rớt) thành từng lần ghi theo ID. */
export function writesOf(received: readonly ReceivedRecord[], from = 0): WriteHit[] {
  const out: WriteHit[] = [];
  received.slice(from).forEach((r, k) => {
    if (r.lost) return;
    const p = [...r.params];
    const index = from + k;
    if (r.instruction === INST.WRITE || r.instruction === INST.REG_WRITE) {
      out.push({
        id: r.id,
        address: p[0]!,
        data: p.slice(1),
        instruction: r.instruction,
        index,
      });
    } else if (r.instruction === INST.SYNC_WRITE) {
      const [address, len] = [p[0]!, p[1]!];
      for (let i = 2; i + len < p.length; i += len + 1) {
        out.push({
          id: p[i]!,
          address,
          data: p.slice(i + 1, i + 1 + len),
          instruction: r.instruction,
          index,
        });
      }
    }
  });
  return out;
}

/** Giá trị byte ghi vào `addr` trong một lần ghi, hoặc `undefined` nếu lần ghi không phủ địa chỉ đó. */
export function byteAt(w: WriteHit, addr: number): number | undefined {
  const k = addr - w.address;
  return k >= 0 && k < w.data.length ? w.data[k] : undefined;
}

/** Các lần ghi bật torque (Torque_Enable ≠ 0) tới một trong `ids` (kể cả quảng bá). */
export function torqueOnWrites(
  received: readonly ReceivedRecord[],
  ids: readonly number[],
  from = 0,
): WriteHit[] {
  return writesOf(received, from).filter(
    (w) => (ids.includes(w.id) || w.id === BROADCAST) && (byteAt(w, ADDR.Torque_Enable) ?? 0) !== 0,
  );
}

/** ID đã nhận lệnh tắt torque (Torque_Enable = 0), theo từng ID; quảng bá tính là mọi ID. */
export function torqueOffIds(received: readonly ReceivedRecord[], from = 0): Set<number> {
  const ids = new Set<number>();
  for (const w of writesOf(received, from)) {
    if (byteAt(w, ADDR.Torque_Enable) !== 0) continue;
    if (w.id === BROADCAST) ALL_IDS.forEach((i) => ids.add(i));
    else ids.add(w.id);
  }
  return ids;
}

/** Mọi gói (đọc hay ghi) có nhắc tới ID `id` (gói đơn tới ID đó, hoặc ID có trong gói SYNC). */
export function packetsTo(received: readonly ReceivedRecord[], id: number, from = 0) {
  return received.slice(from).filter((r) => {
    if (r.id === id) return true;
    const p = [...r.params];
    if (r.instruction === INST.SYNC_READ) return p.slice(2).includes(id);
    if (r.instruction === INST.SYNC_WRITE) return writesOf([r]).some((w) => w.id === id);
    return false;
  });
}

/** Mọi gói ghi tới `id` (không tính quảng bá). */
export function writesTo(received: readonly ReceivedRecord[], id: number, from = 0): WriteHit[] {
  return writesOf(received, from).filter((w) => w.id === id);
}

describe('m1.setup: bộ tách gói ghi của test', () => {
  it('tách WRITE, SYNC_WRITE theo ID; quảng bá tính cho mọi ID; gói rớt bị bỏ', () => {
    const rec = (
      id: number,
      instruction: number,
      params: number[],
      lost: ReceivedRecord['lost'] = null,
    ) => ({ id, instruction, params: Uint8Array.from(params), atMs: 0, lost }) as ReceivedRecord;
    const r = [
      rec(BROADCAST, INST.SYNC_WRITE, [ADDR.Torque_Enable, 1, 13, 1, 16, 0]),
      rec(BROADCAST, INST.WRITE, [ADDR.Torque_Enable, 0]),
      rec(7, INST.WRITE, [ADDR.Goal_Position, 0x00, 0x08]),
      rec(14, INST.WRITE, [ADDR.Torque_Enable, 1], 'dropped'),
      rec(BROADCAST, INST.SYNC_READ, [ADDR.Present_Position, 2, 16, 17]),
    ];
    expect(writesOf(r).map((w) => [w.id, w.address, [...w.data]])).toEqual([
      [13, 40, [1]],
      [16, 40, [0]],
      [BROADCAST, 40, [0]],
      [7, 42, [0, 8]],
    ]);
    expect(torqueOnWrites(r, [13, 14]).map((w) => w.id)).toEqual([13]);
    expect([...torqueOffIds(r)].length).toBe(22);
    expect(packetsTo(r, 16)).toHaveLength(2);
    expect(writesTo(r, 7)).toHaveLength(1);
  });
});
