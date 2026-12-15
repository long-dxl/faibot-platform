---
'@faibotic/contracts': minor
'@faibotic/runtime': minor
---

C5 record, chỉ thêm: `RecordStatus.recovery?: DatasetRecovery` (kết quả khôi phục kho lúc `openDataset`, chuyển tiếp từ recorder; `lostEpisode` là episode bị loại). `RecordDatasetRequest.resume` có hành vi: runtime chuyển cờ xuống cổng ghi thay vì từ chối bằng `runtime.invalid_argument`; lỗi kho (`dataset.state` với `exists`/`locked`, `dataset.meta_invalid` với `resume_mismatch`) đi lên nguyên mã. `CONTRACTS_VERSION` và `RECORD_LINK_VERSION` giữ nguyên.
