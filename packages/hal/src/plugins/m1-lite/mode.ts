// SPDX-License-Identifier: Apache-2.0
// Hai cấu hình robot của plugin `faibot_m1_lite` (docs/M1-LITE-lerobot.md mục 1.3): `tram_ban` (trạm hai tay đặt trên
// bàn: 2 tay 5+1, 3 camera, 12 chiều) và `di_dong` (trạm lắp lên đế và lift: 16 chiều). Mỗi chế độ có `robot_type`
// riêng trong dataset để hai loại dữ liệu không trộn nhầm; plugin không tự đổi chế độ.

/** Chế độ robot. */
export type M1LiteMode = 'tram_ban' | 'di_dong';

/** Hai chế độ, thứ tự hiện trong Studio. */
export const M1_LITE_MODES: readonly M1LiteMode[] = Object.freeze(['tram_ban', 'di_dong']);

/** Chế độ khi không chỉ định: `di_dong`, giữ nguyên hành vi đã có của plugin (16 chiều). */
export const M1_LITE_DEFAULT_MODE: M1LiteMode = 'di_dong';

/**
 * `ArmPlugin.type` và `robot_type` của dataset ở chế độ trạm bàn. Chế độ di động giữ `faibot_m1_lite`
 * (`M1_LITE_ROBOT_TYPE`) để không đổi phần đã làm.
 */
export const M1_LITE_TRAM_BAN_ROBOT_TYPE = 'faibot_m1_lite_tram_ban';

export const isM1LiteMode = (v: unknown): v is M1LiteMode => v === 'tram_ban' || v === 'di_dong';
