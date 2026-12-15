// SPDX-License-Identifier: Apache-2.0
// Đóng gói lệnh, mã hoá giá trị, tách gói trạng thái khỏi luồng byte. Theo scservo_sdk
// (protocol_packet_handler.py): FF FF | ID | LEN | INSTR/ERROR | tham số… | CHK, LEN = số tham số + 2,
// CHK = bù bit của tổng các byte từ ID tới hết tham số. Bản độc lập với @faibotic/sim (T1.3 là trọng tài).
import { STS3215_CONTROL_TABLE, type Reg } from '@faibotic/contracts';
import { BusError } from './status.ts';

/** Độ dài gói lớn nhất SDK chấp nhận (TXPACKET_MAX_LEN, RXPACKET_MAX_LEN). */
export const MAX_PACKET_LEN = 250;

const sum = (b: ArrayLike<number>, from: number, to: number) => {
  let s = 0;
  for (let i = from; i < to; i++) s += b[i]!;
  return ~s & 0xff;
};

/** Đóng gói lệnh; gói dài quá `MAX_PACKET_LEN` thì ném `bus.invalid_argument` như COMM_TX_ERROR của SDK. */
export function encodeInstruction(
  id: number,
  instr: number,
  params: readonly number[],
): Uint8Array {
  if (params.length + 6 > MAX_PACKET_LEN) {
    throw new BusError('bus.invalid_argument', 'gói lệnh quá dài', { length: params.length + 6 });
  }
  const p = Uint8Array.from([0xff, 0xff, id, params.length + 2, instr, ...params, 0]);
  p[p.length - 1] = sum(p, 2, p.length - 1);
  return p;
}

/**
 * Giá trị người dùng → byte trên dây (byte thấp trước). Thanh ghi có bit dấu: sign-magnitude như
 * `encode_sign_magnitude`; không dấu: 0…255 hoặc 0…65535 như `_serialize_data`. Số thực cắt về phía 0
 * như `int()`. Vượt biên hoặc không hữu hạn: `bus.value_out_of_range`.
 */
export function encodeValue(reg: Reg, value: number): number[] {
  const s = STS3215_CONTROL_TABLE[reg];
  if (!Number.isFinite(value)) {
    throw new BusError('bus.value_out_of_range', `${reg}: ${String(value)} không hữu hạn`, { reg });
  }
  let raw = Math.trunc(value);
  if ('signBit' in s) {
    const max = (1 << s.signBit) - 1;
    if (Math.abs(raw) > max) {
      throw new BusError('bus.value_out_of_range', `${reg}: ${raw} vượt ±${max}`, {
        reg,
        value: raw,
        max,
      });
    }
    raw = ((raw < 0 ? 1 : 0) << s.signBit) | Math.abs(raw);
  } else {
    const max = s.size === 1 ? 0xff : 0xffff;
    if (raw < 0 || raw > max) {
      throw new BusError('bus.value_out_of_range', `${reg}: ${raw} ngoài 0…${max}`, {
        reg,
        value: raw,
        max,
      });
    }
  }
  return s.size === 1 ? [raw & 0xff] : [raw & 0xff, (raw >> 8) & 0xff];
}

/** Byte trên dây → giá trị người dùng. */
export function decodeValue(reg: Reg, bytes: ArrayLike<number>): number {
  const s = STS3215_CONTROL_TABLE[reg];
  const raw = s.size === 1 ? bytes[0]! : bytes[0]! | (bytes[1]! << 8);
  if (!('signBit' in s)) return raw;
  const mag = raw & ((1 << s.signBit) - 1);
  return (raw >> s.signBit) & 1 ? -mag : mag;
}

/** Một gói trạng thái đã tách. */
export interface StatusPacket {
  readonly id: number;
  readonly error: number;
  readonly data: Uint8Array;
  /** `false` khi sai checksum. */
  readonly ok: boolean;
}

/**
 * Tách gói trạng thái khỏi luồng byte như `rxPacket` của SDK: tìm FF FF, bỏ một byte khi ID > 0xFD,
 * LEN > 250 hoặc byte lỗi > 0x7F; chờ đủ LEN + 4 byte; đánh dấu gói sai checksum.
 */
export class StatusParser {
  private buf: number[] = [];
  /** Số byte đã bỏ vì không thuộc gói nào. */
  dropped = 0;

  push(bytes: ArrayLike<number>): StatusPacket[] {
    for (let i = 0; i < bytes.length; i++) this.buf.push(bytes[i]!);
    const out: StatusPacket[] = [];
    for (;;) {
      let h = -1;
      for (let i = 0; i + 1 < this.buf.length; i++) {
        if (this.buf[i] === 0xff && this.buf[i + 1] === 0xff) {
          h = i;
          break;
        }
      }
      if (h < 0) {
        // giữ byte FF cuối (có thể là nửa đầu header)
        const keep = this.buf.at(-1) === 0xff ? 1 : 0;
        this.dropped += this.buf.length - keep;
        this.buf = this.buf.slice(this.buf.length - keep);
        break;
      }
      if (h > 0) {
        this.dropped += h;
        this.buf = this.buf.slice(h);
      }
      if (this.buf.length < 5) break;
      const id = this.buf[2]!;
      const len = this.buf[3]!;
      if (id > 0xfd || len > MAX_PACKET_LEN || len < 2 || this.buf[4]! > 0x7f) {
        this.dropped += 1;
        this.buf.shift();
        continue;
      }
      const total = len + 4;
      if (this.buf.length < total) break;
      const pkt = this.buf.splice(0, total);
      out.push({
        id,
        error: pkt[4]!,
        data: Uint8Array.from(pkt.slice(5, total - 1)),
        ok: sum(pkt, 2, total - 1) === pkt[total - 1],
      });
    }
    return out;
  }

  /** Số byte đang chờ đủ gói. */
  get pending(): number {
    return this.buf.length;
  }
}
