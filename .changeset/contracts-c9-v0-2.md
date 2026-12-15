---
'@faibotic/contracts': minor
'@faibotic/lerobot-compat': minor
---

C9 v0.2 (ghi bền, khôi phục sau crash), chỉ thêm: `DatasetWriter.open?` tuỳ chọn làm việc của `begin` và trả `DatasetHandle` kèm `recovery` (`begin` giữ `Promise<void>`); `resume` có hành vi; `DatasetStore.write` nguyên tử; khoá kho tuỳ chọn `DatasetStore.lock`; thêm `DatasetRecovery`, `DatasetStorage`, `DatasetSummary`, `DatasetEpisodeInfo`; lý do `resume_mismatch`, `locked`, `exists` đi trong `detail.reason`, không thêm mã lỗi. `CONTRACTS_VERSION` giữ 2. lerobot-compat: `createV3Writer` cài cả `begin` và `open`, recorder gọi `open` khi writer có; OPFS ghi nguyên tử (`createWritable`, dự phòng file tạm + `move`), khoá Web Locks, file đánh dấu `.faibotic/open.json`, `recoverDataset`, ghi tiếp, `OpfsDatasetStorage` (liệt kê, xem episode, khôi phục, dọn), `parquetDecoder`.
