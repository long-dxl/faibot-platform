# @faibotic/train

`TrainService` (C12): tạo job train trên HF Jobs thẳng từ trình duyệt bằng token của phiên `HubAuth` (OAuth dưới namespace cá nhân, hoặc token fine-grained của tổ chức), xem trạng thái, đọc log (bước, loss, mã lỗi của job), huỷ, ước chi phí trần = giá phần cứng × `timeoutSeconds`. `timeoutSeconds` bắt buộc.

Token chỉ đi vào header (qua `HubAuth.fetch`) và `secrets` của job. Kịch bản trong job và bố cục đầu ra: `tools/train-job/SPEC.md`.

API Jobs giả cho test và e2e: `@faibotic/train/testing` (`FakeJobs`, ghép với `FakeHub` của `@faibotic/hub/testing`).

```sh
pnpm vitest run --project @faibotic/train
```
