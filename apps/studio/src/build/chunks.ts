// SPDX-License-Identifier: Apache-2.0
// Tên chunk cố định cho thư viện tải lười mà `tooling/bundle-budget.json` đo theo tên file (PLAN 3.5 mục 1).
// Chỉ dùng trong vite.config.ts lúc build; không có mã chạy trên trình duyệt.

/** Thư viện `@huggingface/*` (đường `commitIter` của hub, kèm `tasks`, xet wasm glue): một chunk `hub-lib`. */
const HUB_LIB =
  /[\\/]node_modules[\\/](?:\.pnpm[\\/][^\\/]+[\\/]node_modules[\\/])?@huggingface[\\/]/;

/**
 * `three` và phần mở rộng `three/examples` (OrbitControls, GLTFLoader): một chunk `twin-three` dùng chung cho cảnh
 * SO-101 (`twin-scene`) và cảnh Faibot M1 (`m1-scene`). Không gom thì Rolldown tách phần chung thành chunk tên lấy
 * theo module (ví dụ `GLTFLoader-*.js`) rơi vào nhóm `initial` của ngân sách dù chỉ nạp lười.
 */
const THREE = /[\\/]node_modules[\\/](?:\.pnpm[\\/][^\\/]+[\\/]node_modules[\\/])?three[\\/]/;

/**
 * Tên chunk theo id module (dạng `manualChunks` của Rollup, dùng cho `codeSplitting.groups[].name` của
 * Rolldown); `null` là để bundler tự chia. Không gom `@faibotic/hub`: phần gọi thư viện của Platform nằm ở
 * chunk của màn dùng nó.
 */
export function chunkName(id: string): string | null {
  if (HUB_LIB.test(id)) return 'hub-lib';
  if (THREE.test(id)) return 'twin-three';
  return null;
}
