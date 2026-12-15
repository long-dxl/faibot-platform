// SPDX-License-Identifier: Apache-2.0
// VirtualRig: bộ kit ảo (một leader, một follower) sống suốt phiên control.worker, như kit thật vẫn cắm
// khi người dùng ngắt rồi kết nối lại. Điểm ghép của runtime (`runtime/src/worker/`) lấy bus của tay theo
// vai trò khi yêu cầu kết nối có `kind: 'fake'`, bọc bằng `FakeSerialTransport` rồi đưa cho plugin.
// `arm(role, 'faibot_m1')` trả Faibot M1 ảo (`VirtualM1`); không có `type` hoặc `so101_*` thì là SO-101.
import type { ArmRole } from '@faibotic/contracts';
import { ManualClock, type Clock } from '../clock.ts';
import { VirtualM1, type VirtualM1Options } from '../m1/virtual-m1.ts';
import { VirtualArm, type VirtualArmOptions } from './virtual-arm.ts';

/** Tuỳ chọn bộ kit ảo. */
export interface VirtualRigOptions {
  /** Đồng hồ chung của hai tay; trong worker dùng `RealClock`. Mặc định đồng hồ giả. */
  readonly clock?: Clock;
  /** Seed chung (độ lệch lắp ráp, lỗi giả). Mặc định 1. */
  readonly seed?: number;
  /** Tuỳ chọn riêng từng tay. */
  readonly arms?: Partial<Record<ArmRole, Omit<VirtualArmOptions, 'role' | 'clock'>>>;
  /** Tuỳ chọn riêng của M1 ảo theo vai trò (`arm(role, 'faibot_m1')`). */
  readonly m1?: Partial<Record<ArmRole, Omit<VirtualM1Options, 'clock'>>>;
}

/** Loại tay của `VirtualRig.arm`: SO-101 (`so101_leader`, `so101_follower`) hoặc Faibot M1. */
export const M1_ROBOT_TYPE = 'faibot_m1';

/** Bộ kit ảo: tạo tay khi cần lần đầu, giữ nguyên trạng thái servo qua các lần kết nối. */
export class VirtualRig {
  readonly clock: Clock;
  private readonly o: VirtualRigOptions;
  private readonly arms = new Map<ArmRole, VirtualArm>();
  private readonly m1s = new Map<ArmRole, VirtualM1>();

  constructor(o: VirtualRigOptions = {}) {
    this.o = o;
    this.clock = o.clock ?? new ManualClock();
  }

  /**
   * Tay ảo theo vai trò và loại (tạo ở lần gọi đầu, mỗi cặp vai trò–loại một tay). `type` vắng hoặc `so101_*`:
   * SO-101; `'faibot_m1'`: M1 ảo; loại khác: `RangeError`.
   */
  arm(role: ArmRole, type?: 'so101_leader' | 'so101_follower'): VirtualArm;
  arm(role: ArmRole, type: typeof M1_ROBOT_TYPE): VirtualM1;
  arm(role: ArmRole, type?: string): VirtualArm | VirtualM1;
  arm(role: ArmRole, type?: string): VirtualArm | VirtualM1 {
    if (type === M1_ROBOT_TYPE) return this.m1(role);
    if (type !== undefined && !type.startsWith('so101_'))
      throw new RangeError(`bộ kit ảo không có loại tay ${type}`);
    let a = this.arms.get(role);
    if (!a) {
      a = new VirtualArm({
        ...(this.o.seed !== undefined ? { seed: this.o.seed } : {}),
        ...this.o.arms?.[role],
        role,
        clock: this.clock,
      });
      this.arms.set(role, a);
    }
    return a;
  }

  /** M1 ảo theo vai trò (như `arm(role, 'faibot_m1')`); runtime/worker dùng qua `SimRig.m1`. */
  m1(role: ArmRole): VirtualM1 {
    let m = this.m1s.get(role);
    if (!m) {
      m = new VirtualM1({
        ...(this.o.seed !== undefined ? { seed: this.o.seed } : {}),
        ...this.o.m1?.[role],
        clock: this.clock,
      });
      this.m1s.set(role, m);
    }
    return m;
  }

  /** Các tay SO-101 đã tạo. */
  get created(): readonly VirtualArm[] {
    return [...this.arms.values()];
  }

  /** Các M1 ảo đã tạo. */
  get createdM1(): readonly VirtualM1[] {
    return [...this.m1s.values()];
  }
}
