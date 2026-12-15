# Sổ tay buổi demo

Trạng thái: bản nháp. Phần chạy tại chỗ trên robot ảo dùng được. Mọi bước cloud (bridge trên GPU thuê) **chưa chạy thử**: bridge cloud chưa dựng xong, các lệnh ghi ở đây là thiết kế, sẽ sửa sau lần chạy thử đầu tiên.

Buổi demo có hai phần:

1. **Demo giả lập tại chỗ:** Studio trên robot ảo: kết nối, kiểm tra, calibrate, teleop, ghi dataset, xem dataset. Không cần GPU, không tốn tiền.
2. **Demo VLA qua bridge cloud:** policy lớn chạy trên GPU thuê của Hugging Face Jobs, Studio nối tới qua WebSocket. Tốn tiền, cần duyệt bằng văn bản trước mỗi lần bật.

Mất mạng thì bỏ phần 2 và chạy phần 1 bằng bản dự phòng (mục "Bản dự phòng khi mất mạng").

## Trần chi phí

| Mục | Giá trị |
|---|---|
| Loại máy | `a10g-small` (1 GPU A10G) |
| Giá | $1,00/giờ cho máy, cộng $0,01/giờ cho cổng mở; tính theo phút khi job ở Starting hoặc Running (giá tra 21/11/2026 tại https://huggingface.co/docs/hub/jobs-pricing, kiểm lại trước buổi) |
| `timeout` cứng của job | 90 phút |
| Trần mỗi buổi | 1,5 giờ × $1,01 ≈ **$1,52** |
| Số lần bật | Mỗi lần bật GPU là một lần duyệt riêng. Job lỗi, bật lại: duyệt lại |

Quy tắc:

- **Mỗi lần bật GPU cần chủ tài khoản trả tiền duyệt bằng văn bản** (tin nhắn hoặc email có ngày, loại máy, `timeout`, trần tiền). Chưa có văn bản thì không bật; chỉ chạy khô (mục dưới).
- Không đổi loại máy, không tăng `timeout` khi chưa duyệt lại.
- Xong buổi thì tắt ngay, không chờ `timeout`.

## Chuẩn bị (trước buổi 1 ngày)

Máy trình diễn: macOS hoặc Linux, Chrome stable, có `python3` sẵn trong hệ điều hành (chỉ dùng cho bản dự phòng, không cài thêm gì).

1. Lấy bản phát hành mới nhất trên GitHub Release (`faibotic-studio-X.Y.Z.tar.gz` và `.sha256`), giải nén vào một thư mục riêng, kiểm:
   ```sh
   cd faibotic-studio-X.Y.Z && sha256sum -c SHA256SUMS
   ```
   Chưa có bản phát hành thì build từ mã nguồn: `pnpm i && pnpm --filter @faibotic/studio build`, thư mục chạy là `apps/studio/dist` (khoảng 35 MB, đo 22/11/2026).
2. Thử bản dự phòng một lần trên đúng máy trình diễn (mục "Bản dự phòng khi mất mạng"), đi hết phần 1.
3. Mở Studio bản host trên Chrome, chạy hết phần 1 một lần, rồi bấm **Dọn dữ liệu** ở màn Dataset để buổi demo bắt đầu sạch.
4. Phần 2: chuẩn bị checkpoint policy (repo Hub của lab, ghim revision) và tạo khoá chia sẻ của bridge (`python -m policy_bridge gen-key <file>`, xem `services/policy-bridge/README.md`). Khoá chỉ giữ trên máy trình diễn, không gửi qua kênh công khai, không đưa vào ảnh chụp màn hình.
5. Xin duyệt bật GPU bằng văn bản cho đúng ngày demo (mục "Trần chi phí").
6. Kiểm số dư credit của tài khoản Hugging Face trả tiền đủ trần $1,52.

## Phần 1: demo giả lập tại chỗ

1. Mở Studio. Màn **Thiết bị**: chọn nguồn **Robot ảo** cho leader và follower; ở mục **Camera** thêm webcam của máy trình diễn.
2. Màn **Kiểm tra**: quét servo; bật ô giả lập lỗi một lần để cho thấy cách Studio báo lỗi, rồi tắt.
3. Màn **Calibrate**: calibrate hai tay ảo.
4. Màn **Teleop**: kéo leader, follower theo; thử dừng khẩn (Shift+Esc).
5. Màn **Ghi dữ liệu**: ghi 3 episode ngắn.
6. Màn **Dataset**: xem lại episode, chốt dataset.

## Phần 2: bật và tắt bridge cloud (chưa chạy thử)

Đường chính: một job Hugging Face Jobs chạy `policy-bridge` trên `a10g-small`, mở cổng công khai (`expose_public`); xác thực bằng khoá chia sẻ của bridge là lớp bảo vệ duy nhất của cổng. Đường dự phòng khi cổng công khai không dùng được: GPU thuê nơi khác cộng Cloudflare Tunnel (`--behind-proxy`).

### Chạy khô (không tốn tiền, làm khi chưa có văn bản duyệt)

1. Trên máy trình diễn chạy bridge với policy giả, cùng máy:
   ```sh
   python -m policy_bridge serve --key-file <file khoá> --policy fake --fake-camera front=640x480 --fake-chunk 50
   ```
2. Studio nối `ws://127.0.0.1:8765/ws` bằng khoá đó, chạy policy trên robot ảo vài giây, dừng.
3. Đọc to các bước bật và tắt job bên dưới, chỉ ra chỗ sẽ bấm, không bấm.

### Bật (chưa chạy thử)

1. Có văn bản duyệt cho đúng lần này. Ghi giờ bắt đầu.
2. Tạo job `a10g-small`, `timeout` 90 phút, cổng bridge trong danh sách công khai; khoá chia sẻ truyền qua `secrets` của job, không qua lệnh, biến môi trường thường hay nhãn. Lệnh cụ thể: bổ sung sau lần chạy thử.
3. Chờ job sang Running (thời gian kéo image GPU chưa đo). Lấy địa chỉ `wss://…` của cổng công khai.
4. Studio nối địa chỉ đó bằng khoá chia sẻ, nạp policy, chạy trên robot ảo.
5. Theo dõi log job: kết nối lạ hay sai khoá liên tục thì tắt ngay.

### Tắt (chưa chạy thử)

1. Dừng policy trong Studio.
2. Huỷ job tại https://huggingface.co/settings/jobs (hoặc `hf jobs cancel <mã job>` nếu có CLI `huggingface_hub`).
3. Kiểm lại danh sách job: không còn job nào ở Starting hay Running. Ghi giờ tắt, tính tiền đã dùng (phút × giá) và đối chiếu với trang billing.
4. Đổi khoá chia sẻ sau buổi (token cũ mất hiệu lực theo).

## Bản dự phòng khi mất mạng

Chạy phần 1 từ thư mục build bằng `python3` có sẵn, không cần mạng ngoài:

```sh
cd <thư mục site/ của bản phát hành, hoặc apps/studio/dist>
python3 -m http.server 8080 --bind 127.0.0.1
```

Mở **http://localhost:8080/** trên Chrome rồi làm phần 1.

- Chỉ dùng trên `localhost`: bản này không có header bảo mật (CSP, Permissions-Policy). Không mở cho máy khác trong mạng.
- Luôn mở từ trang gốc `/` rồi đi qua menu. Tải lại trang khi đang ở màn khác (ví dụ `/thiet-bi`) sẽ báo 404 vì máy chủ tĩnh này không trả `index.html` cho đường dẫn con; quay lại `/` là được.
- Đã kiểm 22/11/2026 trên Linux, Python 3.12: trang gốc trả 200, file `.wasm` trả `application/wasm`, đường dẫn con trả 404 như trên. Chưa chạy trọn phần 1 trên bản này bằng tay.
- Tắt: Ctrl+C trong cửa sổ terminal.

## Dọn sau buổi

1. Phần 2: làm đủ mục "Tắt", kể cả khi job đã tự dừng do `timeout`.
2. Studio: màn **Dataset** → **Dọn dữ liệu** để xoá dataset và model đã nạp khỏi trình duyệt.
3. Màn **Train**: **Đăng xuất** Hugging Face nếu đã đăng nhập; rồi đóng tab (token chỉ nằm trong bộ nhớ phiên).
4. Tắt bridge chạy cùng máy (Ctrl+C) và máy chủ dự phòng nếu còn chạy.
5. Xoá file khoá chia sẻ cũ sau khi đổi khoá.
6. Ghi lại: giờ bật, giờ tắt, tiền đã dùng, sự cố, việc cần sửa trong sổ tay này.
