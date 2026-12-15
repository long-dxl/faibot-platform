---
'@faibotic/runtime': patch
---

`configure` lỗi lúc vào phiên (teleop, rollout) hoặc sau `finishCalibration`: nhả torque mọi tay vừa cấu hình (từng tay, ngay khi tay đó lỗi hoặc xong) rồi đọc lại `ArmInfo.torque` và ném mã lỗi của HAL; không mở phiên. Nhả lỗi hoặc không xác nhận được torque tắt: vào `fault` với `runtime.estop_incomplete` (báo rút nguồn servo).
