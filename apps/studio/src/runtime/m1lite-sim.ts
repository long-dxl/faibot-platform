// SPDX-License-Identifier: Apache-2.0
// Cấu hình test của Faibot M1 bản gọn ảo trong control.worker thật (`m1LiteTestConfig` của runtime): đế và lift mở theo
// số giả của gói sim, không phải số robot. Chỉ bật khi tab đặt khoá `studio-e2e-m1lite-sim` = `1` trong sessionStorage
// (e2e); mặc định tắt: đế và lift khoá như plugin thật. Cờ đi qua tên worker vì runtime dựng ngay khi worker chạy,
// trước mọi thông điệp.

export const M1_LITE_SIM_KEY = 'studio-e2e-m1lite-sim';

const BASE_NAME = 'control';
const SIM_SUFFIX = '+m1lite-sim';

/** Tên control.worker theo giá trị khoá; chỉ đúng `1` mới bật cấu hình test. */
export function controlWorkerName(flag: string | null): string {
  return flag === '1' ? `${BASE_NAME}${SIM_SUFFIX}` : BASE_NAME;
}

/** Worker có bật cấu hình test của bản gọn ảo không (đọc từ tên worker). */
export function m1LiteTestConfigOf(workerName: string | undefined): boolean {
  return workerName?.split(ROBOT_TAG)[0] === `${BASE_NAME}${SIM_SUFFIX}`;
}

/**
 * Robot ảo bản gọn vật lý cố định (e2e thử chọn sai chế độ): khoá `studio-e2e-m1lite-robot` = `single` (có đế, lift)
 * hoặc `tram_ban` (chỉ hai tay) trong sessionStorage. Vắng: robot ảo theo chế độ kết nối.
 */
export const M1_LITE_ROBOT_KEY = 'studio-e2e-m1lite-robot';
const ROBOT_TAG = '+robot=';

/** Thêm đuôi robot vật lý vào tên worker (giá trị lạ: bỏ qua). */
export function withLiteRobot(name: string, robot: string | null): string {
  return robot === 'single' || robot === 'tram_ban' ? `${name}${ROBOT_TAG}${robot}` : name;
}

/** Robot vật lý cố định đọc từ tên worker; không có: `undefined`. */
export function m1LitePhysicalOf(
  workerName: string | undefined,
): 'single' | 'tram_ban' | undefined {
  const i = workerName?.indexOf(ROBOT_TAG) ?? -1;
  if (i < 0) return undefined;
  const v = workerName!.slice(i + ROBOT_TAG.length);
  return v === 'single' || v === 'tram_ban' ? v : undefined;
}
