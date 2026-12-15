// SPDX-License-Identifier: Apache-2.0
// Dừng khẩn (PLAN 3.5 mục 3): gọi đường khẩn `emergencyTorqueOff()` (C4) của mọi tay song song, không chờ
// mutex của runtime. Đường khẩn nằm trong bus (chốt `bus.halted`, gói quảng bá, đọc lại); ở đây chỉ đặt hạn
// và gom báo cáo. Quá hạn hoặc lỗi ngoài hợp đồng tính là chưa xác nhận.
import type { ArmDevice, EmergencyTorqueReport } from '@faibotic/contracts';
import type { Clock } from '../clock.ts';

/** Một tay cần tắt torque. */
export interface EstopTarget {
  readonly name: string;
  readonly device: ArmDevice;
}

/** Báo cáo của một tay; `timedOut` khi đường khẩn không trả về trong hạn. */
export interface EstopArmReport extends EmergencyTorqueReport {
  readonly name: string;
  readonly timedOut: boolean;
}

/** Kết quả mọi tay. */
export interface EstopResult {
  readonly arms: readonly EstopArmReport[];
  /** Mọi tay đều `confirmed`. */
  readonly confirmed: boolean;
}

export interface EstopOptions {
  readonly clock: Clock;
  /** Hạn cả lượt (ms), mặc định 400 (PLAN 3.5). */
  readonly timeoutMs?: number;
}

/** Danh sách motor không biết được (đường khẩn treo hoặc ném): ghi `*` thay cho tên motor. */
const UNKNOWN: readonly string[] = ['*'];

/**
 * Tắt torque mọi tay song song qua đường khẩn; không ném, luôn trả về trong `timeoutMs`. Gọi đồng bộ
 * `emergencyTorqueOff()` của mọi tay trước `await` đầu tiên, để chốt bus bật ngay trong lượt gọi.
 */
export async function emergencyStop(
  targets: readonly EstopTarget[],
  opts: EstopOptions,
): Promise<EstopResult> {
  const { clock } = opts;
  const timeoutMs = opts.timeoutMs ?? 400;
  const deadline = clock.sleepUntil(clock.now() + timeoutMs).then(() => null);
  const one = (t: EstopTarget): Promise<EstopArmReport> => {
    let p: Promise<EmergencyTorqueReport | null>;
    try {
      p = Promise.resolve(t.device.emergencyTorqueOff());
    } catch {
      p = Promise.resolve({ sent: false, confirmed: false, unconfirmed: UNKNOWN });
    }
    const guarded = p.catch((): EmergencyTorqueReport => ({
      sent: false,
      confirmed: false,
      unconfirmed: UNKNOWN,
    }));
    return Promise.race([guarded, deadline]).then((r) =>
      r
        ? { name: t.name, timedOut: false, ...r }
        : { name: t.name, timedOut: true, sent: false, confirmed: false, unconfirmed: UNKNOWN },
    );
  };
  const arms = await Promise.all(targets.map(one));
  return { arms, confirmed: arms.every((a) => a.confirmed) };
}
