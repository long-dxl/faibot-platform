// SPDX-License-Identifier: Apache-2.0
// Lỗi giả theo kịch bản, tất định theo seed. Loại lỗi trên đường truyền (áp cho từng gói trả lời):
// mất gói, sai checksum, mang ID khác, chèn byte rác, cụt gói, trễ thêm. Lỗi tình trạng servo (điện áp
// thấp, quá nhiệt, kẹt) đặt bằng `VirtualStsBus.setCondition`; rút USB bằng `unplug`; trùng ID bằng hai
// servo cùng ID trong `ids`.

/** Loại lỗi giả trên một gói trả lời. */
export type FaultKind = 'drop' | 'checksum' | 'id_mismatch' | 'garbage' | 'truncate' | 'delay';

/** Một luật lỗi giả; mọi điều kiện ghi ra phải cùng thoả. */
export interface FaultRule {
  readonly kind: FaultKind;
  /** Chỉ áp cho servo này. */
  readonly id?: number;
  /** Chỉ áp cho mã lệnh này (ví dụ 0x02 = READ, 0x82 = SYNC_READ). */
  readonly instruction?: number;
  /** Chỉ áp cho lần khớp thứ n (đếm từ 1, theo từng luật). */
  readonly nth?: readonly number[];
  /** Xác suất áp khi các điều kiện khác thoả (RNG có seed của bus). */
  readonly probability?: number;
  /** `delay`: trễ thêm tối đa (ms), rút đều trong [0, delayMs]; mặc định 5. `garbage`: số byte rác (mặc định 3). */
  readonly amount?: number;
}

/** Một lần lỗi giả đã xảy ra, để test và log QA đối chiếu. */
export interface FaultEvent {
  readonly kind: FaultKind;
  readonly id: number;
  readonly instruction: number;
  readonly atMs: number;
}

/** Lỗi được chọn cho một gói trả lời. */
export interface PickedFault {
  readonly kind: FaultKind;
  readonly amount: number | undefined;
}

/** Chọn lỗi cho từng gói trả lời theo danh sách luật. */
export class FaultInjector {
  private readonly counts: number[];
  private readonly rules: readonly FaultRule[];
  private readonly rng: () => number;
  readonly log: FaultEvent[] = [];

  constructor(rules: readonly FaultRule[], rng: () => number) {
    this.rules = rules;
    this.rng = rng;
    this.counts = rules.map(() => 0);
  }

  /** Trả lỗi áp cho gói trả lời này (luật đầu tiên khớp thắng), hoặc `null`. */
  pick(id: number, instruction: number, atMs: number): PickedFault | null {
    let chosen: FaultRule | null = null;
    this.rules.forEach((r, i) => {
      if (r.id !== undefined && r.id !== id) return;
      if (r.instruction !== undefined && r.instruction !== instruction) return;
      const n = (this.counts[i] = (this.counts[i] ?? 0) + 1);
      if (r.nth && !r.nth.includes(n)) return;
      // luôn rút RNG khi có xác suất, để chuỗi ngẫu nhiên không phụ thuộc luật nào thắng
      if (r.probability !== undefined && this.rng() >= r.probability) return;
      chosen ??= r;
    });
    if (!chosen) return null;
    const c: FaultRule = chosen;
    this.log.push({ kind: c.kind, id, instruction, atMs });
    return { kind: c.kind, amount: c.amount };
  }
}
