// SPDX-License-Identifier: Apache-2.0
// Màn Chạy: policy trong trình duyệt đang chạy bằng GPU (WebGPU) hay CPU (wasm), số đo lúc nạp, và vì sao rơi về
// wasm (ADR 0013 mục 5). Không hiện khi policy không báo EP (bridge, policy giả). p95 lúc nạp từ 90% ngưỡng trở
// lên thì thêm cảnh báo nhẹ: khi chạy máy bận hơn lúc nạp (lấy ảnh, vòng 30 Hz, mô hình 3D), số đo 25/11 chậm hơn
// 150–230 ms, nên dễ quá hạn suy luận và dừng giữa chừng (ADR 0013, sửa 25/11).
import type {
  PolicyExecutionProvider,
  PolicySelfTest,
  WasmFallbackReason,
} from '@faibotic/contracts';
import { fmt } from '../i18n/ui.vi.ts';

/** Nhãn EP. */
export const EP_LABEL: Readonly<Record<PolicyExecutionProvider, string>> = {
  webgpu: 'Chạy bằng GPU (WebGPU)',
  wasm: 'Chạy bằng CPU (wasm)',
};

/** Vì sao không dùng GPU. */
export const FALLBACK_TEXT: Readonly<Record<WasmFallbackReason, string>> = {
  no_webgpu: 'Trình duyệt không có GPU dùng được (WebGPU).',
  software_adapter: 'GPU của trình duyệt là bộ dựng hình phần mềm, chậm hơn CPU.',
  session_failed: 'Không mở được model trên GPU.',
  too_slow: 'GPU chạy model chậm hơn ngưỡng.',
};

/** Tỉ lệ p95 / ngưỡng từ đó hiện cảnh báo sát ngưỡng. */
export const NEAR_LIMIT_RATIO = 0.9;

/** p95 lúc nạp sát ngưỡng (≥ 90%). */
export function nearLimit(selfTest: Pick<PolicySelfTest, 'p95Ms' | 'thresholdMs'>): boolean {
  const { p95Ms, thresholdMs } = selfTest;
  return thresholdMs > 0 && p95Ms >= NEAR_LIMIT_RATIO * thresholdMs;
}

export function PolicyEp({ selfTest }: { readonly selfTest: PolicySelfTest | undefined }) {
  const ep = selfTest?.executionProvider;
  if (selfTest === undefined || ep === undefined) return null;
  const reason = selfTest.fallbackReason;
  const h = selfTest.inferTimeoutMs;
  return (
    <>
      <p className="note" data-testid="run-policy-ep" data-ep={ep}>
        <strong>{EP_LABEL[ep]}</strong>. Suy luận một cụm action mất {fmt(selfTest.p95Ms, 0)} ms
        (p95 lúc nạp), ngưỡng {fmt(selfTest.thresholdMs, 0)} ms.
        {h === undefined ? null : ` Khi chạy, mỗi lần được tối đa ${fmt(h, 0)} ms.`}
        {ep === 'wasm'
          ? ` ${reason === undefined ? '' : `${FALLBACK_TEXT[reason]} `}Tay máy phát cụm hiện tại trong lúc policy tính cụm kế tiếp.`
          : null}
      </p>
      {nearLimit(selfTest) ? (
        <p className="hint hint-warn" role="status" data-testid="run-policy-near-limit">
          Máy chạy policy sát ngưỡng. Khi chạy, máy bận hơn lúc nạp nên một lần suy luận có thể quá
          hạn và tay máy dừng giữa chừng. Đóng bớt tab và ứng dụng nặng, hoặc chạy policy-bridge
          trên máy có GPU.
        </p>
      ) : null}
    </>
  );
}
