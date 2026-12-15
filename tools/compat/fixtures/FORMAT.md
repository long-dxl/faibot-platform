# Định dạng fixture đối chiếu (C14, bản nháp v1)

Fixture là file JSON UTF-8, một file một loại phép tính. Hai chiều dùng chung định dạng:

- **Python → TS** (`producer: "lerobot"`): file nằm trong `tools/compat/fixtures/`, commit vào repo, sinh lại bằng `faibotic_compat.gen_fixtures`. Test TypeScript đọc file và đòi kết quả trùng từng bit. pytest kiểm file đã commit vẫn đúng bằng kết quả LeRobot hiện tại.
- **TS → Python** (`producer: "faibotic-ts"`): test TypeScript ghi file vào thư mục tạm `COMPAT_CASES_DIR` (do `run.sh` tạo, xoá khi xong). pytest đọc, chạy lại bằng hàm của LeRobot, so kết quả. Không commit.

## Trường chung

| Trường | Kiểu | Ý nghĩa |
|---|---|---|
| `format` | string | `<họ>/<loại>@<phiên bản>`, ví dụ `faibotic-compat/normalize@1`. Đổi cấu trúc thì tăng số |
| `lerobot_version` | string | Bản LeRobot làm trọng tài; hiện chỉ nhận `0.6.1` |
| `producer` | `"lerobot"` \| `"faibotic-ts"` | Bên tính `output` |

Số thực ghi theo dạng ngắn nhất đọc lại được đúng (JSON.stringify của JS, `repr` của Python), nên truyền qua lại không mất bit. Số nguyên ghi không có phần thập phân.

## `faibotic-compat/normalize@1`

| Trường | Kiểu | Ý nghĩa |
|---|---|---|
| `bus` | `"feetech"` | Bus của LeRobot dùng để tính (`FeetechMotorsBus`, `apply_drive_mode = True`) |
| `motors` | `{ [tên]: { id, model, norm } }` | `model` theo `MODEL_RESOLUTION` của `tables.py`; `norm` là giá trị của `MotorNormMode` |
| `calibration` | `{ [tên]: MotorCalibration }` | Đúng schema file calibration LeRobot: `id, drive_mode, homing_offset, range_min, range_max` |
| `cases` | mảng `{ op, motor, input, output }` | `op`: `normalize` (thô → đơn vị, `MotorsBus._normalize`) hoặc `unnormalize` (`_unnormalize`) |

Phía Python gọi đúng `bus._normalize({id: int(input)})` hoặc `bus._unnormalize({id: input})` trên một `FeetechMotorsBus` tạo với cổng không tồn tại (khởi tạo không mở cổng).

So khớp: `exact` là số ca có `output` bằng đúng kết quả LeRobot; `max_abs` là lệch tuyệt đối lớn nhất. T0.10 đòi `max_abs < 1e-9` trên 100 ca `normalize` của một khớp `degrees`; T1.5 đòi trùng từng bit với số nguyên và lệch `< 1e-9` với số thực trên ít nhất 10.000 giá trị. Bộ TS → Python hiện có 26.784 ca: mọi giá trị thô 0..4095 của bốn motor, 2.500 giá trị người dùng mỗi motor (gồm ngoài biên), và đòi trùng từng bit cho mọi ca.

## `faibotic-compat/calibration@1`

File calibration JSON của LeRobot và lệnh ghi xuống servo của `write_calibration` (T1.4).

| Trường | Kiểu | Ý nghĩa |
|---|---|---|
| `bus` | `"feetech"` | Bus dùng để ghi (`FeetechMotorsBus`, protocol 0) |
| `motors` | `{ [tên]: { id, model } }` | Motor trên bus; id lấy từ đây như `bus.motors`, không lấy từ calibration |
| `cases` | mảng `{ text, calibration, writes }` | `text`: nội dung file đúng như `Robot._save_calibration` ghi (`draccus` kiểu json, `indent=4`, không có dòng trống cuối); `calibration`: đối tượng tương ứng, giữ thứ tự motor; `writes`: mảng `{ motor, id, data_name, address, length, value, bytes }` theo đúng thứ tự `_write` được gọi, `value` đã qua `_encode_sign`, `bytes` theo `_split_into_byte_chunks` |

Phía Python đọc `text` bằng `draccus.load` như `Robot._load_calibration`, ghi lại bằng `draccus.dump` và so từng byte, rồi chạy `write_calibration` thật với `_write` bị chặn để lấy lệnh ghi. TS → Python: 50 calibration ngẫu nhiên có seed, sáu motor SO-101, thứ tự motor xoay vòng.

## Thêm loại fixture mới

1. Thêm `format` mới (ví dụ `faibotic-compat/calibration-json@1`) vào file này trước khi viết code.
2. Viết hàm sinh trong `faibotic_compat/`, gọi đúng hàm của LeRobot, không chép lại công thức.
3. Test TS đọc fixture; nếu cần chiều TS → Python thì ghi vào `COMPAT_CASES_DIR`.

## `dataset_v3_python/`

Không phải JSON đối chiếu mà là một dataset v3 trọn vẹn do `LeRobotDataset.create` 0.6.1 ghi (`faibotic_compat.python_dataset`): 3 episode trong cùng `data/chunk-000/file-000.parquet` và `meta/episodes/chunk-000/file-000.parquet`, task `Pick`, `Place`, `Pick`, không camera. Test khôi phục và ghi tiếp của TS dùng nó làm dataset Python thật. File JSON đã qua prettier; pytest `test_python_dataset_fixture_is_current` so theo dữ liệu (JSON theo giá trị, parquet theo bảng).
