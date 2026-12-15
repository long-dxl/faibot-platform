// SPDX-License-Identifier: Apache-2.0
// Vite/Vitest nạp file dạng chuỗi qua hậu tố `?raw`; test dùng cách này thay cho node:fs.
declare module '*?raw' {
  const content: string;
  export default content;
}
