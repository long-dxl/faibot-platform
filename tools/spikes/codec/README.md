# @faibotic/spike-codec

Bài thử codec/mux (T3.0): H.264 và AV1 qua WebCodecs, đóng mp4 bằng Mediabunny trong worker, 2 camera 640×480, 30 fps, keyframe mỗi 2 khung (`g=2` như LeRobot), nhịp thời gian thực. File mp4 được kiểm bằng `tools/compat/faibotic_compat/video_gate.py` (PyAV, torchcodec, `decode_video_frames` và `get_video_info` của LeRobot 0.6.1). Kết quả: `KET-QUA.md`.

```sh
pnpm i
COMPAT_PYTHON=/đường/dẫn/venv/bin/python sh tools/spikes/codec/run.sh 10   # 10 giây mỗi cấu hình, Chrome headless
# kết quả: tools/spikes/codec/dist/_out/{result.json, gate.json, sizes.json, *.mp4}
```

`?cases=h264-auto,av1-sw` trên URL để chạy một phần ma trận; `HEADED=1` mở Chrome có cửa sổ.

Ubuntu (máy ảo, Chromium của Playwright, không cần Chrome stable):

```sh
export CHROME=~/.cache/ms-playwright/chromium-1255/chrome-linux64/chrome CHROME_FLAGS=--no-sandbox
sh tools/spikes/codec/run.sh 10
```

## T3.1 (WP-303a): writer v3 thật trong Chrome

`run-t31.sh` chạy `createV3Writer` + `webCodecsVideo()` trong worker (`t31.html`), 2 camera giả đưa thẳng vào writer theo nhịp 30 Hz, gửi dataset về máy chủ preview rồi chạy `tools/compat/tests/test_dataset_v3_video.py` (LeRobotDataset 0.6.1, PyAV và torchcodec).

```sh
sh tools/spikes/codec/run-t31.sh                                    # 10 episode × ~67 khung, H.264
sh tools/spikes/codec/run-t31.sh "episodes=10&frames=60&codec=av1&tag=av1"
sh tools/spikes/codec/run-t31.sh "episodes=10&frames=60&mode=quantizer&q=34&tag=q34"
sh tools/spikes/codec/run-t31.sh "episodes=1&frames=9000&save=0&tag=ram"   # RAM episode 5 phút
# kết quả: dist/_out/<tag>/{result.json, rss.txt, dataset/}
```
