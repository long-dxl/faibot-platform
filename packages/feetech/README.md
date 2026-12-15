# @faibotic/feetech

Driver giao thức Feetech SCS/STS (STS3215) trên một `SerialTransport`: đóng/mở gói, checksum, PING/READ/WRITE,
SYNC_READ/SYNC_WRITE, thời hạn mỗi lần thử như LeRobot (byte × (n + 3) + 50 ms), retry ≤ 3 (T1.2),
mã hoá sign-magnitude theo `tables.py` của LeRobot 0.6.1, chặn ghi thanh ghi chỉ-đọc, mã lỗi `bus.*`.
Chỉ gói này chạm byte trên bus. Byte gửi lên dây trùng `FeetechMotorsBus` (T1.1, `test/golden.test.ts`).

```sh
pnpm vitest run --project @faibotic/feetech
COMPAT_PYTHON=$HOME/lerobot-env/bin/python sh tools/compat/bus/run.sh
```
