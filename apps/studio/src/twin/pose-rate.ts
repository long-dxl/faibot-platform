// SPDX-License-Identifier: Apache-2.0
// Giới hạn nhịp đẩy tư thế vào twin 3D. Twin chỉ vẽ khi tư thế đổi, nên đẩy tư thế thưa hơn thì vẽ thưa hơn. Màn
// Chạy dùng để twin không tranh GPU với policy (WebGPU) và đường ảnh camera: trên máy chỉ có GPU phần mềm, vẽ
// 30 Hz làm suy luận chậm, hàng đợi action cạn và phiên vào lỗi.

/** Mốc lần đẩy gần nhất (ms, `performance.now()`), giữ qua các lần render. */
export interface PoseClock {
  current: number;
}

/**
 * Đẩy tư thế ngay nếu đã quá `1000 / maxHz` ms từ lần trước, không thì hẹn đúng lúc đủ khoảng (lần sau đè lần
 * hẹn trước, nên luôn đẩy tư thế mới nhất). Không có `maxHz` thì đẩy ngay; `maxHz` = 0 thì giữ nguyên tư thế (không
 * vẽ). Trả hàm huỷ lần hẹn, dùng làm cleanup của `useEffect`.
 */
export function pushPose(
  last: PoseClock,
  maxHz: number | undefined,
  apply: () => void,
  now: () => number = () => performance.now(),
): () => void {
  const run = () => {
    last.current = now();
    apply();
  };
  if (maxHz !== undefined && maxHz <= 0) return () => {};
  const wait = maxHz === undefined ? 0 : last.current + 1000 / maxHz - now();
  if (wait <= 0) {
    run();
    return () => {};
  }
  const t = setTimeout(run, wait);
  return () => clearTimeout(t);
}
