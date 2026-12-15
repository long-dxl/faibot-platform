// SPDX-License-Identifier: Apache-2.0
// Theo dõi byte lỗi của servo giữa phiên (WP-210, PLAN 3.7 điểm 2, T2.9). Đầu vào là `ArmDevice.lastStatus()`
// đọc ngay sau mỗi lần `readState` thành công: byte lỗi nằm sẵn trong gói trả lời `SYNC_READ`, không thêm gói
// nào vào tick. Tick mất gói không gọi `observe`, nên không cộng và không xoá bộ đếm. Ngưỡng đều tạm,
// chưa đo trên servo thật.
import type { ArmRole, BusError, ServoWarning } from '@faibotic/contracts';
import { FEETECH_ERROR_BIT } from '@faibotic/contracts';

/** Số lần đọc liền có bit thì cảnh báo (`active: true`). */
export const SERVO_WARN_READS = 3;
/** Số lần đọc liền không còn bit thì gỡ cảnh báo (`active: false`). */
export const SERVO_CLEAR_READS = 3;
/**
 * Bit OVERHEAT hay OVERLOAD giữ từ chừng này (ms) thì follower vào `fault` (chốt 24/11/2026, bằng
 * `faultDetectMs` của tooling/ec). Thời gian giữ tính từ lần đọc sạch cuối cùng (cận trên: bit bật lúc nào đó sau lần
 * đọc đó). Như watchdog lệnh, vòng trip sớm một nhịp: nếu đợi tới tick sau thì thời gian giữ sẽ vượt mốc trước khi
 * lệnh giữ vị trí kịp đi (`horizonMs` = chu kỳ + 2 × hạn nóng), nên fault xảy ra trước mốc tính từ lúc bit bật.
 */
export const SERVO_TRIP_MS = 200;
/** Lọc nhiễu: cần ít nhất chừng này lần đọc liền có bit (một gói đơn lẻ không bao giờ gây fault). */
export const SERVO_TRIP_MIN_READS = 3;
/** Bit gây fault ở follower và mã báo tương ứng. VOLTAGE, ANGLE, OVERELE chỉ cảnh báo. */
export const SERVO_TRIP_CODES: readonly (readonly [BusError, number])[] = [
  ['bus.overheat', FEETECH_ERROR_BIT.OVERHEAT],
  ['bus.stall', FEETECH_ERROR_BIT.OVERLOAD],
];
/** Lúc vào phiên: từ nhiệt này (°C) thì cảnh báo, vẫn vào phiên. */
export const ENTRY_WARN_C = 60;
/**
 * Lúc vào phiên: từ nhiệt này (°C) thì từ chối. Bằng `Max_Temperature_Limit` mặc định của servo ảo (70);
 * không đọc thanh ghi đó trên servo vì `ArmDevice` không có lệnh đọc riêng (servo thật chưa kiểm, đo ở WP-701).
 */
export const ENTRY_LIMIT_C = 70;

/** Mã lỗi theo nhóm bit của byte trạng thái (cùng cách gom với `statusErrorCode` của `@faibotic/feetech`). */
export const SERVO_STATUS_CODES: readonly (readonly [BusError, number])[] = [
  ['bus.overheat', FEETECH_ERROR_BIT.OVERHEAT],
  ['bus.low_voltage', FEETECH_ERROR_BIT.VOLTAGE],
  ['bus.stall', FEETECH_ERROR_BIT.OVERLOAD],
  ['bus.servo_status', FEETECH_ERROR_BIT.ANGLE | FEETECH_ERROR_BIT.OVERELE],
];

interface Track {
  on: number;
  off: number;
  active: boolean;
}

/** Quyết định sau một lần đọc. */
export interface ServoObservation {
  readonly warnings: readonly ServoWarning[];
  /** Motor follower có OVERHEAT/OVERLOAD kéo dài: vòng phải `trip` với `code` (`bus.overheat`, `bus.stall`). */
  readonly trip: ServoTrip | null;
}

/** Yêu cầu trip: motor, mã, thời gian giữ bit (cận trên, ms), số lần đọc liền có bit. */
export interface ServoTrip {
  readonly motor: string;
  readonly code: BusError;
  readonly sinceMs: number;
  readonly reads: number;
}

/** Bộ theo dõi của một tay trong một phiên. */
export class ServoMonitor {
  private readonly tracks = new Map<string, Track>();
  /** `motor\0mã` → chuỗi đọc liền có bit gây fault: mốc bắt đầu (lần đọc sạch trước đó) và số lần đọc. */
  private readonly runs = new Map<string, { onset: number; reads: number }>();
  /** `motor\0mã` → lần đọc sạch gần nhất. */
  private readonly clean = new Map<string, number>();

  constructor(
    readonly role: ArmRole,
    /** Follower thì OVERHEAT, OVERLOAD kéo dài gây `fault`; leader chỉ cảnh báo (leader không giữ lực). */
    readonly canTrip: boolean,
    /** Motor mà OVERLOAD chỉ cảnh báo (`ArmCapabilities.stallWarnOnly`, ví dụ kẹp giữ vật). */
    readonly stallWarnOnly: ReadonlySet<string> = new Set(),
  ) {}

  /**
   * Một lần đọc thành công: `status` là byte lỗi theo motor, `now` đồng hồ vòng (ms), `t` đồng hồ chung cho
   * sự kiện, `horizonMs`: tới lúc quyết định kế tiếp (trip sớm nếu khi đó đã quá `SERVO_TRIP_MS`). Trả các cảnh
   * báo đổi trạng thái và yêu cầu trip (nếu có).
   */
  observe(
    status: Readonly<Record<string, number>>,
    now: number,
    t: number,
    horizonMs = 0,
  ): ServoObservation {
    const warnings: ServoWarning[] = [];
    let trip: ServoObservation['trip'] = null;
    for (const [motor, byte] of Object.entries(status)) {
      for (const [code, mask] of SERVO_STATUS_CODES) {
        const key = `${motor}\u0000${code}`;
        let tr = this.tracks.get(key);
        if (!tr) {
          tr = { on: 0, off: 0, active: false };
          this.tracks.set(key, tr);
        }
        if (byte & mask) {
          tr.on++;
          tr.off = 0;
          if (!tr.active && tr.on >= SERVO_WARN_READS) {
            tr.active = true;
            warnings.push({ role: this.role, t, motor, code, active: true });
          }
        } else {
          tr.off++;
          tr.on = 0;
          if (tr.active && tr.off >= SERVO_CLEAR_READS) {
            tr.active = false;
            warnings.push({ role: this.role, t, motor, code, active: false });
          }
        }
      }
      for (const [code, mask] of SERVO_TRIP_CODES) {
        const key = `${motor}\u0000${code}`;
        if ((byte & mask) === 0) {
          this.runs.delete(key);
          this.clean.set(key, now);
          continue;
        }
        let run = this.runs.get(key);
        if (!run) {
          // Chưa có lần đọc sạch nào (bit có ngay từ lần đọc đầu): tính từ lần đọc này.
          run = { onset: this.clean.get(key) ?? now, reads: 0 };
          this.runs.set(key, run);
        }
        run.reads++;
        if (code === 'bus.stall' && this.stallWarnOnly.has(motor)) continue;
        if (
          this.canTrip &&
          trip === null &&
          run.reads >= SERVO_TRIP_MIN_READS &&
          now + horizonMs - run.onset >= SERVO_TRIP_MS
        ) {
          trip = { motor, code, sinceMs: now - run.onset, reads: run.reads };
        }
      }
    }
    return { warnings, trip };
  }

  /** Cảnh báo đang bật (để test và log). */
  activeWarnings(): readonly { readonly motor: string; readonly code: BusError }[] {
    const out: { motor: string; code: BusError }[] = [];
    for (const [key, tr] of this.tracks) {
      if (!tr.active) continue;
      const [motor, code] = key.split('\u0000') as [string, BusError];
      out.push({ motor, code });
    }
    return out;
  }
}

/** Kết quả kiểm nhiệt lúc vào phiên của một tay. */
export interface EntryCheck {
  readonly warnings: readonly ServoWarning[];
  /** Motor làm phiên bị từ chối (bit OVERHEAT hoặc từ `ENTRY_LIMIT_C`). */
  readonly reject: {
    readonly motor: string;
    readonly temperatureC: number;
    readonly bit: boolean;
  } | null;
}

/**
 * Lúc vào phiên (trước `configure`, torque chưa bật): `temps` từ `readTemperatures`, `status` là
 * `lastStatus()` ngay sau đó (byte lỗi của chính các gói trả lời đó).
 */
export function checkEntryTemperatures(
  role: ArmRole,
  temps: Readonly<Record<string, number>>,
  status: Readonly<Record<string, number>>,
  t: number,
): EntryCheck {
  const warnings: ServoWarning[] = [];
  let reject: EntryCheck['reject'] = null;
  for (const [motor, temperatureC] of Object.entries(temps)) {
    const bit = ((status[motor] ?? 0) & FEETECH_ERROR_BIT.OVERHEAT) !== 0;
    if (bit || temperatureC >= ENTRY_WARN_C) {
      warnings.push({ role, t, motor, code: 'bus.overheat', active: true, temperatureC });
    }
    if (reject === null && (bit || temperatureC >= ENTRY_LIMIT_C)) {
      reject = { motor, temperatureC, bit };
    }
  }
  return { warnings, reject };
}
