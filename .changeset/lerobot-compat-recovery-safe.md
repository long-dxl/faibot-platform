---
'@faibotic/lerobot-compat': patch
---

Khôi phục an toàn hơn: kho chưa có episode chốt mà không có dấu ghi dở thì báo `dataset.state` (`detail.reason = 'unknown_layout'`), không xoá gì; kiểm file episode đã chốt theo `meta/episodes` nên ghi tiếp và khôi phục được dataset LeRobot Python (nhiều episode một file); cắt task thừa của episode dở khỏi `tasks.parquet` để khớp `total_tasks`. `recoverDataset(store, { decode, encode })`, `OpfsDatasetStorage` nhận `encodeParquet`.

Writer dọn cả task mới của episode lỗi khỏi `tasks.parquet` (về bản trước, hoặc xoá khi chưa có episode); `finalize` giữ file đánh dấu khi dọn chưa sạch để lần mở sau khôi phục được thay vì báo `unknown_layout`.
