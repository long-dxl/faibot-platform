# @faibotic/studio

Faibotic Studio: ứng dụng web Vite + React, 8 màn (Thiết bị, Kiểm tra, Calibrate, Teleop, Ghi dữ liệu, Dataset, Train, Chạy). Giao diện tiếng Việt, sáng/tối, 390–1280 px. Studio chỉ gọi `runtime` qua RPC tới `control.worker`, không chạm driver.

```sh
pnpm --filter @faibotic/studio dev        # máy chủ dev
pnpm --filter @faibotic/studio build      # bản build vào dist/
pnpm --filter @faibotic/studio e2e        # build + Playwright + axe (Chrome hệ thống)
pnpm vitest run --project @faibotic/studio
```

E2E đọc `E2E_BROWSERS` (mặc định `chrome`; CI: `chrome,msedge`) và `STUDIO_PORT` (mặc định 4173).

Bridge policy chạy cùng máy mặc định ở cổng 8765 (`ws://localhost:8765`). Cổng localhost khác hoặc host khác khai lúc build qua `FAIBOTIC_BRIDGE_HOSTS`, ví dụ `FAIBOTIC_BRIDGE_HOSTS=ws://localhost:9000 pnpm --filter @faibotic/studio build` (xem mục "Bridge của lab" trong README gốc).

Chưa có kit: ở màn Thiết bị chọn nguồn **Robot ảo**. Bản build thường chạy runtime thật (`@faibotic/runtime/worker`) trong `control.worker` trên bus ảo, có ô giả lập lỗi ở màn Kiểm tra; bản giả của Studio (`src/runtime/fake-runtime.ts`) chỉ dựng khi build với `VITE_STUDIO_RUNTIME=fake` (e2e `e2e/fake/`).

Faibot M1 (follower, chỉ bus ảo): màn Thiết bị chọn **Faibot M1**, mô tả 20 servo lấy từ `describeArm` của plugin `faibot_m1`. Calibrate 3 bước `prepare`, `zero`, `gripper_range` (kẹp ảo tự quét 2,4 s). Lỗi giả của M1 theo `M1_SIM_FAULTS` của runtime, gồm `pair_mismatch`, `servo_overload`, `wheel_torque_on`, `outside_soft_limits`. Ghi dữ liệu và chạy policy khoá với M1. `src/runtime/fake-m1.ts` (bản giả) được giữ trùng bản thật bằng `fake-m1-parity.test.ts`; e2e bản thường: `e2e/m1-real.spec.ts`.

Vào phiên lỗi (teleop, ghi, chạy policy) mà runtime đã nhả torque follower: Studio hiện "Không vào được phiên, tay đã nhả lực. Đỡ tay trước khi thử lại." (cả SO-101).
