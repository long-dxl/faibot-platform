---
'@faibotic/contracts': minor
---

Thêm cổng policy `data/policy-link.ts` (`POLICY_LINK_VERSION` 1): lệnh `open`, `infer`, `cancel`, `reset`, `dispose` và trả lời `ack`, `phase` giữa control.worker và policy.worker. Chỉ thêm; không có token hay URL trên cổng, mã lỗi dùng lại `POLICY_ERROR_CODES`.
