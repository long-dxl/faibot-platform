// SPDX-License-Identifier: Apache-2.0
// Cho phép import CSS chỉ để lấy tác dụng phụ (Vite gom vào bản build).
declare module '*.css';

// Nội dung CSS dạng chuỗi (hậu tố `?raw` của Vite), dùng trong test.
declare module '*.css?raw' {
  const content: string;
  export default content;
}
