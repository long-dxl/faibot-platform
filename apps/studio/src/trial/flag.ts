// SPDX-License-Identifier: Apache-2.0
// Platform bản dùng thử (build `PLATFORM_APP=1`, tooling/platform-app.ts): robot ảo, không đăng nhập Hugging Face,
// không gửi dữ liệu ra ngoài origin. Hằng số được Vite thay lúc build, nên phần dùng thử bị loại khỏi bản thường.
export const PLATFORM_TRIAL: boolean = import.meta.env.VITE_PLATFORM_APP === '1';
