# @faibotic/spike-coop-coep

Bài thử: Studio có chạy đủ mà không bật cross-origin isolation không (ONNX Runtime Web wasm/WebGPU, parquet-wasm, WebCodecs + Mediabunny, trong worker, dưới CSP của Studio). Kết quả: `KET-QUA.md`.

```sh
pnpm i
pnpm vitest run --project @faibotic/spike-coop-coep   # model ONNX tí hon chạy được trên ORT (Node)
pnpm --filter @faibotic/spike-coop-coep build
pnpm --filter @faibotic/spike-coop-coep preview       # mở http://localhost:5180 bằng Chrome
```
