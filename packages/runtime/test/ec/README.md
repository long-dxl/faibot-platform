# Test độ bền và edge case (Tầng 1b): cách viết

Mã ca theo dạng `EC.<nhóm>.<số>` (`tooling/acceptance-criteria.json`). File này chỉ nói cách dùng bộ chèn lỗi.

## Quy ước

- Tiêu đề test mở đầu bằng mã `EC.<nhóm>.<n>: ...`, nhóm là `P` (Platform), `D` (Dataset), `S` (Mô phỏng), `K` (Chạy dài), `F` (Fuzz). Dùng `ec('EC.P.5', 'mô tả')` để mã sai dạng bị báo ngay. Test tự kiểm của bộ chèn lỗi dùng tiền tố thường `ec.harness.*`, không tính vào nghiệm thu.
- Ngưỡng chỉ nằm ở `tooling/ec/thresholds.json`. TypeScript đọc qua `EC` của `tooling/ec/index.ts`; Python và tooling đọc thẳng file JSON. Không viết số ngưỡng tay trong test.
- Lỗi sản phẩm test tìm ra: không sửa trong lane viết test. Chép thành ca cố định với `it.fails(ec('EC.x.n', 'lỗi đã biết: ...'))`: xanh khi lỗi còn, đỏ khi đã sửa (lúc đó đổi thành `it`). Báo lỗi kèm mã test.
- E2e chỉ kiểm thứ tự sự kiện và câu báo. Mọi ngưỡng thời gian kiểm ở rig đồng hồ ảo.

## Ngưỡng đã chốt (24/11/2026)

| Khoá | Giá trị | Nghĩa |
|---|---|---|
| `faultDetectMs` | 200 | chèn lỗi tới lúc runtime vào `fault` |
| `faultStopMs` | 200 | chèn lỗi tới gói lệnh chuyển động cuối trên dây |
| `faultHoldMs` | 3000 | giữ vị trí rồi mới tắt lực |
| `estopMs` | 400 | dừng khẩn, gồm đọc lại xác nhận |
| `baseWatchdogMs` | 250 | đế tự phanh khi mất lệnh (cộng dốc phanh) |
| `fuzzRuns`, `fuzzSeed` | 10000, cố định | fuzz bản PR |
| `simSeeds`, `simPassMin` | 20, 18 | sim ngẫu nhiên hoá, đo bằng chuyên gia kịch bản |
| `memGrowthMax` | 0,1 | soak: bộ nhớ cuối ≤ 1,1 × mốc đầu |

## 1. Rig đồng hồ ảo: `packages/runtime/test/ec/harness.ts`

Runtime thật của control.worker trên robot ảo (`so101` hoặc `m1lite`), qua HAL, StsBus, transport giả tới bus ảo, một `VirtualClock` chung. Đồng hồ là `VirtualClock` của runtime, không phải `ManualClock` của sim: `ManualClock.sleep` tua ngay nên không chạy được vòng 30 Hz cùng bus ảo; bus ảo vẫn nhận đồng hồ qua cầu `simClock` như các test twin.

```ts
const r = await EcRig.teleop({ robot: 'so101' });      // nối hai tay, bật lực, teleop 1 s
const i = await r.inject({ kind: 'bus_loss' }, 0.5);    // chèn ở giữa chu kỳ 30 Hz, trả t0
const rep = await r.measure(i);                          // chạy tới t0 + hạn giữ + 1 s rồi đo
expect(verdict(rep, 'hold')).toEqual([]);
r.close();
```

Lỗi chèn được (`EcFault`): `bus_loss` (rút USB; M1 bản gọn chọn `bus`), `servo_silent`, `servo_flag` (`overheat`, `overload`, `low_voltage`), `reply_garbage` (lật byte gói trả lời theo xác suất), `nan_command` (lệnh đế/lift NaN, M1 bản gọn), `worker_stall` (đồng hồ nhảy, không timer nào dậy), `lift_stall` (lift chạm cữ hoặc kẹt), `estop`, `deadman` (ngừng bơm lệnh đế). Lệnh đế giữ phím: `r.driveBase({ base: { x: 0.1, y: 0, theta: 0 } })`, `r.stopBase()`.

Số đo (`SafeReport`) lấy từ nhật ký gói lệnh của bus ảo, không tin trạng thái runtime tự khai:

- `detectMs`: lần đầu vào `fault`, `estopping`, `estopped`;
- `lastMotionMs`: gói chuyển động cuối (goal vị trí đổi và lệch vị trí thật quá `holdToleranceSteps`, hoặc goal vận tốc khác 0);
- `torqueOffMs`, `firstTorqueOffMs`, `torqueUnconfirmed` (bus còn cắm mà chưa nhận lệnh tắt), `torqueUnreachable` (bus đã rút);
- `codes` (mã `runtime.error` sau t0), `unhandled` (promise bị từ chối không ai bắt).

`verdict(rep, mode)` trả danh sách vi phạm: `hold` (fault ≤ 200 ms, ngừng lệnh ≤ 200 ms, giữ lực tới hạn rồi tắt), `estop` (tắt lực ≤ 400 ms), `stop` (chỉ đòi ngừng lệnh trong `limitMs`, dùng cho đế: `EC.baseWatchdogMs` + dốc phanh), `none` (lỗi không được dừng phiên). `worstPhase(run)` chạy ở mọi pha của `EC.injectPhases` và trả ca xấu nhất; luôn đo theo ca xấu nhất. `summary(id, rep)` in một dòng số đo cho log nghiệm thu.

## 2. Bộ kiểm dữ liệu: `packages/lerobot-compat/test/ec/invariants.ts`

Gọi sau khi chèn lỗi và mở lại kho:

- `storeDigest(store)` và `digestDiff(a, b)`: băm từng file, cho ca bị từ chối (kho phải trùng từng byte);
- `snapshotCommitted(store, decode)` và `committedDiff(before, after)`: nội dung đã giải mã của từng episode đã chốt (cột `action`, `observation.state`, `timestamp`, chỉ số) và `total_episodes`;
- `markerState(store)`: dấu ghi dở `.faibotic/open.json` và file tạm;
- `fakeVideo`: bộ mã hoá giả cho test Node.

Bất biến 5 (nạp bằng LeRobotDataset 0.6.1) chạy ở pytest đêm.

## 3. E2e: `apps/studio/e2e/ec/inject.ts`

| Hàm | Ca |
|---|---|
| `unplugUsb`, `virtualFault` | rút USB ảo, lỗi servo giả qua màn Kiểm tra (phiên vẫn chạy khi đổi màn) |
| `installCameraControl` (trước `goto`), `cameraFreeze`, `cameraDropEvery`, `cameraDisconnect`, `cameraStats` | camera rớt khung, camera mất; chỉ camera nguồn "usb". CHƯA DÙNG ĐƯỢC: bọc ở main thread làm camera tụt còn 2 fps (test `ec.harness.camera` đang `fixme`); cần làm lại bằng camera giả từ canvas |
| `storageQuota(page, bytesLeft, quota)` | đầy OPFS: lệnh ghi ở trang và mọi worker ném `QuotaExceededError`, `estimate` báo hết chỗ |
| `setTabHidden`, `freezePage` | đổi tab, ngủ hoặc tab bị đóng băng |
| `setOffline`, `cutAfter(page, url, n, { offline })` | mất mạng, rớt giữa chừng sau n yêu cầu |
| `reloadWhileRecording`, `secondPage` | reload giữa episode, hai tab |
| `pageHeap`, `WorkerHeapProbe` | heap trang, heap từng dedicated worker (CDP `Target.setAutoAttach` không flatten, `Target.sendMessageToTarget`) |
| `timeToUi`, `reportRealClock` | đối chứng đồng hồ thật, chỉ ghi log, cảnh báo khi p95 > `EC.realClockWarnP95Ms` |

## 4. Fuzz: `tooling/ec/fuzz.ts` và `tooling/ec/index.ts`

fast-check 4.10.2 (MIT), chỉ là devDependency. Bản 4.11.0 mới phát hành 21/11/2026, chưa đủ 2 tuần nên chưa dùng.

```ts
fc.assert(
  fc.property(jsonTextMutant(MẪU_HỢP_LỆ), (text) => {
    const clean = prototypeGuard();
    const out = noCrash(() => parse(text), byName('CalibrationFormatError'));
    clean();
    // out.ok: kiểm giá trị trả về; !out.ok: lỗi đúng hợp đồng
  }),
  fuzzParams('EC.F.4'),
);
```

- `jsonMutant(mẫu, { nonJson })` cho đích nhận đối tượng; `jsonTextMutant(mẫu)` cho đích nhận chuỗi (đột biến cấu trúc, khoá `__proto__`, số biên, cắt cụt, lật ký tự).
- "Crash" là mọi lỗi bộ nhận không nhận: `byCode('dataset.', 'bus.')`, `byName(...)`, `anyOf(...)`. Bất đồng bộ: `noCrashAsync`.
- `fuzzParams(id, scale)`: PR dùng seed cố định; đêm đặt `EC_FUZZ_SEED=random` (seed được in để chạy lại), `EC_FUZZ_RUNS` đổi số ca.

Mẫu: `packages/runtime/test/ec/harness.test.ts` (EC.P.1 và bảng mọi loại lỗi), `packages/lerobot-compat/test/ec/dataset-sample.test.ts` (EC.D.3), `packages/lerobot-compat/test/ec/fuzz-calibration.test.ts` (EC.F.4), `apps/studio/e2e/ec/ec-harness.spec.ts`.
