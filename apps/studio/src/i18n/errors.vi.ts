// SPDX-License-Identifier: Apache-2.0
// Thông điệp lỗi tiếng Việt tra theo mã lỗi (C7). Người dùng chỉ thấy chữ ở đây, không thấy `message` kỹ thuật.
import type { ContractError, ErrorCode, TrainErrorCode } from '@faibotic/contracts';
import type {
  BusErrorCode,
  CameraErrorCode,
  HalErrorCode,
  RuntimeErrorCode,
  StudioErrorCode,
} from './codes.ts';
import type { RealtimeKind } from '../runtime/record.ts';
import { LOAD_POLICY_RPC_TIMEOUT_MS, POLICY_OPEN_TIMEOUT_MS } from '../runtime/control-timeouts.ts';

/** Mức độ: `error` chặn thao tác đang làm, `warning` chỉ nhắc. */
export type Severity = 'error' | 'warning';

/** Thông điệp hiển thị cho một mã lỗi. */
export interface ErrorText {
  readonly title: string;
  readonly hint: string;
  readonly severity: Severity;
}

const bus: Readonly<Record<BusErrorCode, ErrorText>> = {
  'bus.timeout': {
    title: 'Servo không trả lời',
    hint: 'Kiểm tra dây nối giữa các servo và nguồn cấp cho tay máy. Nếu chỉ một servo lỗi, xem lại ID của servo đó ở màn Kiểm tra.',
    severity: 'error',
  },
  'bus.checksum': {
    title: 'Dữ liệu trên bus bị nhiễu',
    hint: 'Gói tin nhận về sai checksum. Cắm cáp USB thẳng vào máy, không qua hub, và kiểm tra dây nối giữa các servo.',
    severity: 'error',
  },
  'bus.id_mismatch': {
    title: 'Servo trả lời sai ID',
    hint: 'Servo trả lời không khớp ID đã gọi. Làm lại bước đặt ID ở màn Kiểm tra.',
    severity: 'error',
  },
  'bus.id_duplicate': {
    title: 'Có hai servo trùng ID',
    hint: 'Tháo bớt servo khỏi bus rồi đặt lại ID cho từng cái một ở màn Kiểm tra.',
    severity: 'error',
  },
  'bus.garbage': {
    title: 'Nhận dữ liệu không đọc được',
    hint: 'Có thể chọn nhầm cổng hoặc sai tốc độ baud. SO-101 dùng baud 1.000.000; kiểm tra lại cổng ở màn Thiết bị.',
    severity: 'error',
  },
  'bus.low_voltage': {
    title: 'Điện áp nguồn thấp',
    hint: 'Kiểm tra bộ nguồn và đầu cắm. Không teleop hay ghi dữ liệu khi điện áp thấp vì servo có thể yếu lực đột ngột.',
    severity: 'warning',
  },
  'bus.overheat': {
    title: 'Servo quá nhiệt',
    hint: 'Runtime đã dừng phiên để bảo vệ servo. Đỡ tay máy, để servo nguội vài phút và tránh giữ tay ở tư thế chịu tải lâu.',
    severity: 'error',
  },
  'bus.stall': {
    title: 'Khớp bị kẹt',
    hint: 'Khớp không tới được vị trí lệnh. Kiểm tra vật cản, dây vướng, hoặc giới hạn khớp sau khi calibrate.',
    severity: 'error',
  },
  'bus.disconnected': {
    title: 'Mất kết nối với tay máy',
    hint: 'Cáp USB bị rút hoặc nguồn bị tắt. Đặt tay máy về tư thế nghỉ, cắm lại rồi kết nối lại ở màn Thiết bị.',
    severity: 'error',
  },
  'bus.port_closed': {
    title: 'Cổng USB đã đóng',
    hint: 'Cổng bị ứng dụng khác chiếm hoặc vừa bị rút. Đóng LeRobot hay terminal đang mở cổng này, rồi kết nối lại ở màn Thiết bị.',
    severity: 'error',
  },
  'bus.register_read_only': {
    title: 'Thanh ghi này chỉ đọc được',
    hint: 'Platform đã chặn lệnh ghi trước khi gửi xuống servo, tay máy không bị ảnh hưởng. Xuất gói chẩn đoán và gửi cho nhóm phát triển.',
    severity: 'error',
  },
  'bus.servo_status': {
    title: 'Servo báo lỗi trạng thái',
    hint: 'Servo báo vượt góc hoặc quá tải điện. Tắt torque, đưa khớp về giữa hành trình, kiểm tra calibration rồi thử lại.',
    severity: 'error',
  },
  'bus.value_out_of_range': {
    title: 'Giá trị vượt giới hạn của servo',
    hint: 'Lệnh gửi xuống servo nằm ngoài dải thanh ghi cho phép nên Platform không gửi. Kiểm tra calibration của tay này; nếu lặp lại, xuất gói chẩn đoán và gửi cho nhóm phát triển.',
    severity: 'error',
  },
  'bus.invalid_argument': {
    title: 'Lệnh tới servo không hợp lệ',
    hint: 'Lỗi bên trong Platform, tay máy không nhận lệnh này. Tải lại trang; nếu lặp lại, xuất gói chẩn đoán và gửi cho nhóm phát triển.',
    severity: 'error',
  },
  'bus.halted': {
    title: 'Bus đang khoá sau dừng khẩn',
    hint: 'Lệnh tới servo bị chặn cho tới khi Đặt lại phiên. Đỡ tay máy về tư thế an toàn rồi bấm Đặt lại.',
    severity: 'warning',
  },
};

const hal: Readonly<Record<HalErrorCode, ErrorText>> = {
  'hal.motor_missing': {
    title: 'Thiếu servo trên bus',
    hint: 'Có servo không trả lời khi quét. Kiểm tra dây nối tới servo đó và ID của nó ở màn Kiểm tra.',
    severity: 'error',
  },
  'hal.wrong_model': {
    title: 'Servo không đúng loại',
    hint: 'SO-101 dùng servo STS3215; Faibot M1 dùng STS3095 ở pan, vai, khuỷu, lift và STS3215 ở các servo còn lại. Kiểm tra lại servo ở vị trí báo lỗi, hoặc chọn đúng loại robot ở màn Thiết bị.',
    severity: 'error',
  },
  'hal.calibration_invalid': {
    title: 'Calibration chưa hợp lệ',
    hint: 'Có khớp chưa được xoay khi ghi hành trình nên min bằng max. Bấm Ghi lại và xoay từng khớp hết cỡ hai phía.',
    severity: 'error',
  },
  'hal.calibration_mismatch': {
    title: 'File calibration không khớp tay máy',
    hint: 'File thiếu khớp hoặc khác ID servo. Chọn đúng file của tay này, hoặc calibrate lại.',
    severity: 'error',
  },
  'hal.plugin_api_version': {
    title: 'Plugin tay máy không cùng phiên bản',
    hint: 'Tải lại trang để lấy bản Platform mới nhất. Nếu vẫn lỗi, báo cho nhóm phát triển tên loại tay đang dùng.',
    severity: 'error',
  },
  'hal.not_calibrated': {
    title: 'Tay máy chưa được calibrate',
    hint: 'Platform chưa có calibration của tay này nên không đọc góc khớp hay gửi lệnh. Vào màn Calibrate để ghi mới, hoặc nạp file calibration đã có của tay này.',
    severity: 'error',
  },
  'hal.torque_on': {
    title: 'Tay máy đang giữ lực, chưa ghi được calibration',
    hint: 'Platform không ghi calibration xuống servo khi torque đang bật. Đỡ tay máy, tắt torque ở màn Kiểm tra rồi ghi lại.',
    severity: 'error',
  },
  'hal.pair_mismatch': {
    title: 'Hai servo của một khớp lệch nhau, đã tắt torque cả cặp',
    hint: 'Hai servo cùng lái khớp đang lệch góc, hoặc một servo không trả lời. Đỡ tay máy, kiểm tra dây và bánh răng của khớp được báo rồi bấm Đặt lại. Đặt lại chỉ gỡ khoá: Platform đo lại cặp khi bật torque và chỉ bật khi hai servo đã khớp nhau.',
    severity: 'error',
  },
  'hal.out_of_soft_limits': {
    title: 'Tay máy đang ngoài giới hạn an toàn',
    hint: 'Platform không bật torque khi có khớp nằm ngoài giới hạn mềm, vì servo sẽ giật về. Tắt torque, đưa khớp được báo vào trong giới hạn bằng tay rồi bật lại.',
    severity: 'error',
  },
  'hal.config_mismatch': {
    title: 'Servo không nhận cấu hình vừa ghi',
    hint: 'Đọc lại giới hạn torque hoặc khoá EEPROM không đúng giá trị đã ghi. Kiểm tra nguồn và dây của servo được báo, rồi kết nối lại.',
    severity: 'error',
  },
  'hal.torque_enable_failed': {
    title: 'Không bật được torque ở đủ servo',
    hint: 'Có servo không nhận lệnh bật torque nên Platform đã tắt torque cả tay. Kiểm tra nguồn và dây của servo được báo, rồi bật lại.',
    severity: 'error',
  },
  'hal.base_watchdog': {
    title: 'Mất lệnh lái đế, đế đã dừng',
    hint: 'Platform không nhận lệnh mới từ bàn phím hoặc gamepad trong thời hạn (mặc định 250 ms) nên cho đế phanh về 0. Đưa tab Platform lên trước, thả hết phím rồi bấm lại để lái tiếp.',
    severity: 'warning',
  },
  'hal.lift_not_homed': {
    title: 'Lift chưa về gốc',
    hint: 'Lift chỉ nhận lệnh sau khi về gốc trong phiên này. Bấm Về gốc lift, chờ xong rồi thử lại.',
    severity: 'error',
  },
  'hal.lift_limit': {
    title: 'Lệnh lift vượt giới hạn, đã kẹp lại',
    hint: 'Độ cao yêu cầu nằm ngoài giới hạn mềm hoặc cách độ cao hiện tại quá xa. Lift dừng ở mức cho phép; nếu lift không theo kịp, kiểm tra tải và cơ cấu nâng.',
    severity: 'warning',
  },
  'hal.lift_homing_timeout': {
    title: 'Về gốc lift không xong, đã nhả lực lift',
    hint: 'Lift không chạm công tắc gốc trong thời hạn hoặc bị kẹt. Đỡ phần thân trên, kiểm tra vật cản và công tắc hành trình rồi về gốc lại.',
    severity: 'error',
  },
};

const runtime: Readonly<Record<RuntimeErrorCode, ErrorText>> = {
  'runtime.busy': {
    title: 'Tay máy đang bận',
    hint: 'Một phiên khác đang dùng tay này. Dừng phiên đang chạy rồi thử lại.',
    severity: 'error',
  },
  'runtime.invalid_state': {
    title: 'Chưa làm được thao tác này lúc này',
    hint: 'Thao tác không hợp với bước hiện tại. Dừng phiên đang chạy hoặc làm các bước trước theo thứ tự rồi thử lại.',
    severity: 'error',
  },
  'runtime.invalid_argument': {
    title: 'Lệnh gửi tới bộ điều khiển không hợp lệ',
    hint: 'Thông số phiên không hợp lệ (fps, giới hạn an toàn hoặc loại tay) nên tay máy không nhận lệnh. Tải lại trang; nếu lặp lại, xuất gói chẩn đoán và gửi cho nhóm phát triển.',
    severity: 'error',
  },
  'runtime.invalid_joint_map': {
    title: 'Ghép khớp leader và follower không hợp lệ',
    hint: 'Bảng ghép thiếu khớp hoặc không khớp loại tay đã kết nối. Kiểm tra loại tay leader và follower ở màn Thiết bị rồi bắt đầu teleop lại.',
    severity: 'error',
  },
  'runtime.internal': {
    title: 'Bộ điều khiển gặp lỗi bên trong',
    hint: 'Runtime đã dừng phiên và tắt torque để an toàn. Tải lại trang; nếu lặp lại, xuất gói chẩn đoán và gửi cho nhóm phát triển.',
    severity: 'error',
  },
  'runtime.deadline_missed': {
    title: 'Vòng điều khiển bị trễ',
    hint: 'Máy đang bận. Đóng bớt tab và ứng dụng nặng, giữ tab Platform ở phía trước.',
    severity: 'warning',
  },
  'runtime.throttled': {
    title: 'Trình duyệt đang giảm nhịp tab',
    hint: 'Tab Platform bị ẩn hoặc máy tiết kiệm pin. Đưa tab Platform lên trước và cắm sạc khi teleop.',
    severity: 'warning',
  },
  'runtime.watchdog': {
    title: 'Mất lệnh điều khiển, tay máy giữ nguyên vị trí',
    hint: 'Không có lệnh mới trong 200 ms nên runtime giữ vị trí. Kiểm tra tay leader và cáp USB rồi bắt đầu lại.',
    severity: 'error',
  },
  'runtime.estop': {
    title: 'Đã dừng khẩn',
    hint: 'Torque mọi tay đã tắt. Đỡ tay máy về tư thế an toàn rồi bấm Đặt lại để làm tiếp.',
    severity: 'error',
  },
  'runtime.estop_incomplete': {
    title: 'Chưa xác nhận tắt được lực giữ. Ngắt nguồn servo ngay.',
    hint: 'Lệnh dừng khẩn đã gửi nhưng chưa đọc lại được Torque tắt ở mọi motor. Rút nguồn điện của tay máy (không chỉ rút USB), đỡ tay khi rút, rồi cắm lại và Đặt lại.',
    severity: 'error',
  },
  'runtime.recorder_unavailable': {
    title: 'Bộ ghi dữ liệu không phản hồi',
    hint: 'Episode đang ghi đã bị bỏ, teleop vẫn chạy. Ghi lại episode này; nếu lặp lại, xuất gói chẩn đoán và gửi cho nhóm phát triển.',
    severity: 'error',
  },
  'runtime.motion_source_stale': {
    title: 'Lệnh lái đến muộn, đã bỏ qua',
    hint: 'Lệnh từ bàn phím hoặc gamepad tới bộ điều khiển quá hạn. Đóng bớt tab nặng và giữ tab Platform ở phía trước.',
    severity: 'warning',
  },
  'runtime.motion_source_conflict': {
    title: 'Bàn phím và gamepad cùng lái, đế đã dừng',
    hint: 'Hai nguồn đang cùng giữ lệnh khác nhau. Thả một nguồn ra, chỉ lái bằng bàn phím hoặc gamepad.',
    severity: 'warning',
  },
  'runtime.motion_locked': {
    title: 'Chờ thả phím sau dừng khẩn',
    hint: 'Sau dừng khẩn, thả hết phím và nút trên gamepad, rồi bấm lại để lái tiếp.',
    severity: 'warning',
  },
};

const camera: Readonly<Record<CameraErrorCode, ErrorText>> = {
  'camera.permission_denied': {
    title: 'Chưa được phép dùng camera',
    hint: 'Bấm biểu tượng camera trên thanh địa chỉ, chọn Cho phép, rồi tải lại trang.',
    severity: 'error',
  },
  'camera.not_found': {
    title: 'Không tìm thấy camera',
    hint: 'Cắm camera USB vào máy rồi quét lại.',
    severity: 'error',
  },
  'camera.in_use': {
    title: 'Camera đang được ứng dụng khác dùng',
    hint: 'Đóng ứng dụng gọi video hoặc tab khác đang dùng camera này.',
    severity: 'error',
  },
  'camera.disconnected': {
    title: 'Camera bị ngắt',
    hint: 'Platform đã dừng ghi để không lưu dữ liệu lệch. Cắm lại camera và ghi lại episode này.',
    severity: 'error',
  },
  'camera.unsupported': {
    title: 'Trình duyệt không đọc được khung camera',
    hint: 'Dùng Chrome hoặc Edge bản mới trên máy tính.',
    severity: 'error',
  },
  'camera.overconstrained': {
    title: 'Camera không hỗ trợ độ phân giải hoặc fps đã chọn',
    hint: 'Chọn 640×480 ở 30 fps, hoặc một mức camera báo hỗ trợ.',
    severity: 'error',
  },
  'camera.frame_leak': {
    title: 'Khung ảnh không được giải phóng',
    hint: 'Lỗi bên trong Platform. Xuất gói chẩn đoán và gửi cho nhóm phát triển.',
    severity: 'error',
  },
};

const studio: Readonly<Record<StudioErrorCode, ErrorText>> = {
  'runtime.worker_failed': {
    title: 'Bộ điều khiển không khởi động được',
    hint: 'Bấm Thử lại. Nếu vẫn lỗi, tải lại trang hoặc dùng Chrome, Edge bản mới trên máy tính. Tay máy đang chạy thì ngắt nguồn trước.',
    severity: 'error',
  },
  'runtime.rpc_timeout': {
    title: 'Bộ điều khiển không phản hồi',
    hint: 'Thử lại sau vài giây. Nếu lặp lại, tải lại trang; tay máy sẽ giữ nguyên vị trí khi mất lệnh.',
    severity: 'error',
  },
  'runtime.version_mismatch': {
    title: 'Các phần của Platform không cùng phiên bản',
    hint: 'Tải lại trang để lấy bản mới nhất (Ctrl+Shift+R).',
    severity: 'error',
  },
  'runtime.unknown_method': {
    title: 'Lệnh không được hỗ trợ',
    hint: 'Lỗi bên trong Platform. Tải lại trang; nếu lặp lại, xuất gói chẩn đoán và gửi cho nhóm phát triển.',
    severity: 'error',
  },
  'runtime.handler_failed': {
    title: 'Bộ điều khiển gặp lỗi',
    hint: 'Lỗi bên trong Platform. Tải lại trang; nếu lặp lại, xuất gói chẩn đoán và gửi cho nhóm phát triển.',
    severity: 'error',
  },
  'hal.calibration_file': {
    title: 'File calibration sai định dạng',
    hint: 'Chọn file JSON do LeRobot hoặc Platform tạo cho đúng loại tay. File SO-101 có đủ 6 khớp với id, drive_mode, homing_offset, range_min, range_max; file Faibot M1 có định dạng faibot-m1-calibration/1.',
    severity: 'error',
  },
  'bus.serial_unsupported': {
    title: 'Trình duyệt không hỗ trợ cổng USB',
    hint: 'Dùng Chrome hoặc Edge bản mới trên máy tính. Trong lúc chờ, dùng robot ảo để làm quen các bước.',
    severity: 'error',
  },
  'runtime.fake_only': {
    title: 'Bản này mới chạy với robot ảo',
    hint: 'Driver cho tay thật chưa có trong bản Platform này. Chọn nguồn Robot ảo để thử các bước; cổng USB dùng được khi bản có driver phát hành.',
    severity: 'warning',
  },
  'dataset.storage_low': {
    title: 'Bộ nhớ trên máy sắp đầy',
    hint: 'Còn dưới 2 GB. Tải dataset lên Hugging Face hoặc xoá episode cũ trước khi ghi tiếp.',
    severity: 'warning',
  },
  'dataset.storage_full': {
    title: 'Hết chỗ lưu trên máy',
    hint: 'Còn dưới 500 MB nên Platform dừng ghi. Các episode đã lưu vẫn còn nguyên; tải dataset lên rồi xoá bản trên máy để có chỗ.',
    severity: 'error',
  },
};

// Mã của dataset, hub, policy: contracts đã khai báo (data/dataset.ts, data/hub.ts, data/policy.ts)
// nhưng chưa xuất ở điểm vào của gói, nên khoá theo miền; test TUI.3 đối chiếu đủ danh sách với file nguồn.
const dataset: Readonly<Record<`dataset.${string}`, ErrorText>> = {
  'dataset.state': {
    title: 'Thao tác ghi dataset sai thứ tự',
    hint: 'Lỗi bên trong Platform, episode đang ghi chưa bị lưu dở. Dừng phiên ghi, tải lại trang rồi ghi lại episode này.',
    severity: 'error',
  },
  'dataset.frame_invalid': {
    title: 'Khung dữ liệu không hợp lệ',
    hint: 'Một khung thiếu khớp, thiếu camera hoặc có giá trị lạ nên Platform không ghi. Kiểm tra tay máy và camera vẫn kết nối, rồi ghi lại episode này.',
    severity: 'error',
  },
  'dataset.meta_invalid': {
    title: 'Thông tin dataset không hợp lệ',
    hint: 'Tên dataset, fps hoặc cấu hình camera không hợp lệ. Sửa lại ở bước tạo dataset rồi thử lại.',
    severity: 'error',
  },
  'dataset.quota': {
    title: 'Hết chỗ lưu trên máy',
    hint: 'Trình duyệt từ chối ghi thêm vì hết hạn mức. Các episode đã lưu vẫn còn nguyên; tải dataset lên rồi xoá bản trên máy để có chỗ.',
    severity: 'error',
  },
  'dataset.io': {
    title: 'Không đọc hoặc ghi được dataset trên máy',
    hint: 'Trình duyệt báo lỗi bộ nhớ cục bộ. Đóng các tab Platform khác, tải lại trang rồi thử lại; nếu lặp lại, xuất gói chẩn đoán và gửi cho nhóm phát triển.',
    severity: 'error',
  },
  'dataset.encode_failed': {
    title: 'Không mã hoá được video của episode',
    hint: 'Bộ mã hoá video của trình duyệt báo lỗi nên episode đang ghi bị bỏ. Các episode đã lưu vẫn còn nguyên. Ghi lại episode này; nếu lặp lại, thử giảm số camera hoặc đổi codec.',
    severity: 'error',
  },
  'dataset.codec_unsupported': {
    title: 'Trình duyệt không hỗ trợ codec video đã chọn',
    hint: 'Trình duyệt này không mã hoá được codec đã chọn với độ phân giải của camera. Đổi codec (H.264 hoặc AV1) hoặc giảm độ phân giải camera ở bước tạo dataset, rồi thử lại.',
    severity: 'error',
  },
  'dataset.realtime': {
    title: 'Không giữ được thời gian thực khi ghi',
    hint: 'Máy không theo kịp nhịp ghi nên Platform bỏ episode này để không lưu dữ liệu lệch. Đóng bớt tab và ứng dụng nặng, giảm số camera, rồi ghi lại.',
    severity: 'error',
  },
};

/** Câu riêng cho `dataset.realtime` theo `detail.kind` (PLAN 3.7 mục 1). */
const REALTIME: Readonly<Record<RealtimeKind, ErrorText>> = {
  gap: {
    title: 'Mất số đọc khớp quá 3 tick liền',
    hint: 'Episode bị bỏ để dataset không có khung thủng. Kiểm tra cáp USB cắm thẳng vào máy, không qua hub, rồi ghi lại episode này.',
    severity: 'error',
  },
  camera_stale: {
    title: 'Ảnh camera trễ quá 3 chu kỳ',
    hint: 'Camera gửi khung chậm hơn vòng điều khiển nên episode bị bỏ. Kiểm tra camera còn cắm, giảm số camera hoặc độ phân giải, rồi ghi lại.',
    severity: 'error',
  },
  join: {
    title: 'Ảnh và số đọc khớp không khớp nhau',
    hint: 'Bộ ghi không ghép được ảnh với số đọc khớp đúng tick nên episode bị bỏ. Đóng bớt tab khác rồi ghi lại episode này.',
    severity: 'error',
  },
  no_reading: {
    title: 'Tay máy chưa có số đọc hoặc lệnh',
    hint: 'Một khớp chưa có số đọc hay lệnh nào nên episode bị bỏ, không ghi giá trị đoán. Kiểm tra hai tay vẫn kết nối và đang teleop, rồi ghi lại episode này.',
    severity: 'error',
  },
};

/** Câu riêng của màn Ghi dữ liệu và Dataset theo `detail`. */
const DATASET_EXISTS: ErrorText = {
  title: 'Tên dataset đã có trên máy',
  hint: 'Bấm "Ghi tiếp dataset này" để nối thêm episode sau các episode đã lưu, hoặc đặt tên khác.',
  severity: 'error',
};
const DATASET_NAME: ErrorText = {
  title: 'Tên dataset chưa đúng dạng',
  hint: 'Tên có dạng tổ-chức/tên-dataset như trên Hugging Face, ví dụ lab-robot/gap-khoi. Chỉ dùng chữ không dấu, số, dấu gạch và dấu chấm.',
  severity: 'error',
};
const CLEAR_OPEN: ErrorText = {
  title: 'Dataset đang mở để ghi',
  hint: 'Chốt dataset ở màn Ghi dữ liệu trước rồi mới dọn được.',
  severity: 'error',
};

/** Khôi phục dataset đang mở để ghi ở tab này. */
const RECOVER_OPEN: ErrorText = {
  title: 'Dataset đang mở để ghi',
  hint: 'Chốt dataset ở màn Ghi dữ liệu trước; dataset đang ghi không cần khôi phục.',
  severity: 'error',
};

/** `dataset.state` với `reason = 'locked'`: tab khác đang ghi dataset này (Web Locks). */
const DATASET_LOCKED: ErrorText = {
  title: 'Dataset đang được ghi ở tab Platform khác',
  hint: 'Dừng ghi hoặc đóng tab kia rồi thử lại. Dữ liệu trên máy chưa bị thay đổi.',
  severity: 'warning',
};

/**
 * Khôi phục báo `dataset.state` (không phải khoá): kho không đủ thông tin để biết episode nào còn dùng được, ví dụ
 * thiếu `meta/info.json` mà không có file đánh dấu. Không tự xoá, không giục xoá.
 */
const RECOVER_STATE: ErrorText = {
  title: 'Không khôi phục được dataset này',
  hint: 'Thư mục dataset thiếu thông tin để biết episode nào còn dùng được (có thể thiếu meta/info.json). Platform không xoá file nào; dữ liệu vẫn nguyên trên máy. Xuất gói chẩn đoán và gửi cho nhóm phát triển.',
  severity: 'error',
};

/** `dataset.state` với `reason = 'unknown_layout'`: thư mục có dữ liệu nhưng không phải dataset Platform ghi dở. */
const UNKNOWN_LAYOUT: ErrorText = {
  title: 'Thư mục này không phải dataset Platform đang ghi dở',
  hint: 'Trong thư mục có file Platform không nhận ra, nên Platform không khôi phục và không xoá gì. Kiểm tra lại tên dataset; nếu cần giúp, xuất gói chẩn đoán và gửi cho nhóm phát triển.',
  severity: 'error',
};

/** `dataset.meta_invalid` với `reason = 'missing_stats'`: dataset ghi bằng bản Platform cũ, `meta/stats.json` thiếu. */
const MISSING_STATS: ErrorText = {
  title: 'Dataset này thiếu thống kê, không ghi tiếp được',
  hint: 'Dataset này ghi bằng bản Platform cũ nên thiếu thống kê; hãy tạo dataset mới để ghi tiếp.',
  severity: 'error',
};

/** `dataset.meta_invalid` với `reason = 'resume_mismatch'`: ghi tiếp với fps hoặc camera khác lần trước. */
const RESUME_MISMATCH: ErrorText = {
  title: 'Không ghi tiếp được: cấu hình khác dataset đã có',
  hint: 'Dataset trên máy ghi với tần số hoặc bộ camera khác. Chọn đúng các camera như lần ghi trước, hoặc đặt tên dataset mới.',
  severity: 'error',
};

/** `dataset.io` với `reason = 'missing_files'`: thiếu file của episode đã chốt. */
const MISSING_FILES: ErrorText = {
  title: 'Dataset thiếu file của episode đã lưu',
  hint: 'Platform không xoá file nào. Có thể trình duyệt đã dọn bớt bộ nhớ. Xuất gói chẩn đoán và gửi cho nhóm phát triển trước khi ghi tiếp vào dataset này.',
  severity: 'error',
};

/**
 * `dataset.io` với `reason = 'corrupt'`: kiểm toàn vẹn (`verifyDataset`) thấy file hỏng hoặc lệch nhau (thiếu khung, số
 * khung mp4 khác số hàng…) lúc ghi tiếp, khôi phục hay tải lên; `detail.path` là file hỏng, `detail.action` là thao tác.
 */
function datasetCorrupt(d: NonNullable<ContractError['detail']>): ErrorText {
  const path = typeof d['path'] === 'string' ? d['path'] : '';
  const file = path === '' ? '' : ` File hỏng: ${path}.`;
  const what =
    d['action'] === 'upload'
      ? 'Platform dừng tải lên, chưa gửi file nào lên Hugging Face, và không sửa hay xoá file nào trên máy.'
      : 'Platform không ghi tiếp, không sửa và không xoá file nào.';
  return {
    title: 'Dataset trên máy bị hỏng',
    hint: `${what}${file} Đừng tải dataset này lên để train. Xuất gói chẩn đoán và gửi cho nhóm phát triển; các episode cần ghi lại vào một dataset mới.`,
    severity: 'error',
  };
}

/** `runtime.invalid_argument` khi fps của dataset khác fps teleop. */
const RECORD_FPS: ErrorText = {
  title: 'Fps của dataset khác fps teleop',
  hint: 'Dataset phải ghi đúng tần số của vòng teleop. Chốt dataset này rồi mở dataset mới với cùng fps, hoặc bắt đầu lại teleop.',
  severity: 'error',
};

const hub: Readonly<Record<`hub.${string}`, ErrorText>> = {
  'hub.not_signed_in': {
    title: 'Chưa đăng nhập Hugging Face',
    hint: 'Đăng nhập Hugging Face ở màn Dataset hoặc màn Train rồi thử lại. Nếu đã đăng nhập, phiên có thể đã hết hạn (token chỉ giữ tới khi tải lại trang).',
    severity: 'error',
  },
  'hub.unauthorized': {
    title: 'Token Hugging Face không còn hiệu lực',
    hint: 'Token sai hoặc đã bị thu hồi. Đăng xuất rồi đăng nhập lại, hoặc tạo token mới trên Hugging Face.',
    severity: 'error',
  },
  'hub.forbidden_namespace': {
    title: 'Không có quyền ghi vào tổ chức này',
    hint: 'Tài khoản chưa được cấp quyền ghi ở namespace đã chọn. Chọn namespace cá nhân, hoặc nhờ quản trị tổ chức cấp quyền và dùng token fine-grained.',
    severity: 'error',
  },
  'hub.missing_permission': {
    title: 'Token thiếu quyền cần thiết',
    hint: 'Tạo token fine-grained mới trên Hugging Face có quyền ghi repo, rồi dán lại ở màn Dataset.',
    severity: 'error',
  },
  'hub.payment_required': {
    title: 'Tài khoản Hugging Face hết credit',
    hint: 'Hugging Face từ chối vì hết credit hoặc vượt hạn mức gói. Kiểm tra gói tài khoản trên Hugging Face rồi thử lại.',
    severity: 'error',
  },
  'hub.not_found': {
    title: 'Không tìm thấy repo hoặc file',
    hint: 'Kiểm tra lại tên repo, namespace và đường dẫn file. Repo riêng tư cần đăng nhập đúng tài khoản có quyền đọc.',
    severity: 'error',
  },
  'hub.rate_limited': {
    title: 'Gửi quá nhiều yêu cầu tới Hugging Face',
    hint: 'Hugging Face tạm giới hạn tài khoản. Chờ vài phút rồi thử lại.',
    severity: 'warning',
  },
  'hub.network': {
    title: 'Mất kết nối tới Hugging Face',
    hint: 'Kiểm tra mạng rồi thử lại. Dữ liệu trên máy vẫn còn nguyên.',
    severity: 'error',
  },
  'hub.oauth_failed': {
    title: 'Đăng nhập Hugging Face không thành công',
    hint: 'Đăng nhập bị gián đoạn hoặc bị từ chối. Bấm Đăng nhập lại và hoàn tất trong cùng tab.',
    severity: 'error',
  },
  'hub.oauth_state_missing': {
    title: 'Phiên đăng nhập đã hết hạn',
    hint: 'Đăng nhập được mở ở tab khác hoặc đã dùng rồi. Bấm Đăng nhập lại trong tab Platform này.',
    severity: 'error',
  },
  'hub.token_invalid': {
    title: 'Token không đúng dạng',
    hint: 'Token Hugging Face bắt đầu bằng hf_. Với tổ chức, cần token fine-grained cấp cho tổ chức đó; tạo lại trên Hugging Face rồi dán vào.',
    severity: 'error',
  },
  'hub.invalid_argument': {
    title: 'Thông tin gửi lên Hugging Face không hợp lệ',
    hint: 'Kiểm tra lại tên repo, namespace và token đã nhập rồi thử lại.',
    severity: 'error',
  },
  'hub.aborted': {
    title: 'Đã huỷ tải lên',
    hint: 'Thao tác bị huỷ giữa chừng, dữ liệu trên máy vẫn còn nguyên. Bấm Tải lên để làm lại.',
    severity: 'warning',
  },
};

const policy: Readonly<Record<`policy.${string}`, ErrorText>> = {
  'policy.not_loaded': {
    title: 'Chưa nạp policy',
    hint: 'Chọn model ACT ở màn Chạy policy và chờ nạp xong rồi bắt đầu.',
    severity: 'error',
  },
  'policy.load_failed': {
    title: 'Không nạp được policy',
    hint: 'File model hỏng hoặc tải dở. Tải lại model từ Hugging Face rồi thử lại.',
    severity: 'error',
  },
  'policy.unsupported_model': {
    title: 'Model không được hỗ trợ',
    hint: 'Platform chạy model ACT huấn luyện cho SO-101 với đúng số khớp và camera. Chọn model khác, hoặc huấn luyện lại với cấu hình của tay này.',
    severity: 'error',
  },
  'policy.shape_mismatch': {
    title: 'Dữ liệu vào không khớp model',
    hint: 'Số khớp hoặc số camera khác lúc huấn luyện. Kết nối đúng camera và tay máy như dataset đã dùng để huấn luyện.',
    severity: 'error',
  },
  'policy.webgpu_unavailable': {
    title: 'Máy chưa chạy được policy trong trình duyệt',
    hint: 'Cả GPU (WebGPU) lẫn CPU (wasm) đều không mở được model này. Dùng Chrome hoặc Edge bản mới, đóng bớt tab và ứng dụng nặng rồi nạp lại, hoặc chạy policy-bridge trên máy có GPU.',
    severity: 'error',
  },
  'policy.inference_failed': {
    title: 'Policy chạy lỗi',
    hint: 'Runtime đã dừng tay máy. Tải lại trang rồi thử lại; nếu lặp lại, xuất gói chẩn đoán và gửi cho nhóm phát triển.',
    severity: 'error',
  },
  'policy.busy': {
    title: 'Policy đang bận',
    hint: 'Một lượt suy luận khác chưa xong. Chờ vài giây rồi thử lại.',
    severity: 'warning',
  },
  'policy.timeout': {
    title: 'Policy trả lời quá chậm',
    hint: 'Tay máy giữ nguyên vị trí khi chờ. Đóng bớt tab và ứng dụng nặng, hoặc dùng policy-bridge trên máy có GPU.',
    severity: 'error',
  },
  'policy.state_invalid': {
    title: 'Số đọc của robot không dùng được cho policy',
    hint: 'Có khớp không đọc được giá trị hợp lệ nên Platform đã dừng policy. Nếu là lift (lift_axis.height_mm): bấm Về gốc lift rồi chạy lại. Khớp khác: kiểm tra dây và nguồn của servo được báo.',
    severity: 'error',
  },
  'policy.disposed': {
    title: 'Policy đã được giải phóng',
    hint: 'Model đã đóng sau phiên trước. Nạp lại model rồi bắt đầu.',
    severity: 'error',
  },
  'policy.aborted': {
    title: 'Đã dừng chạy policy',
    hint: 'Lượt chạy bị huỷ giữa chừng. Bấm Bắt đầu để chạy lại.',
    severity: 'warning',
  },
  'policy.unauthorized': {
    title: 'policy-bridge từ chối khoá truy cập',
    hint: 'Khoá sai, phiên đã hết hạn, hoặc bridge vừa đổi model. Lấy khoá mới từ người chạy policy-bridge rồi kết nối lại.',
    severity: 'error',
  },
  'policy.disconnected': {
    title: 'Mất kết nối tới policy-bridge',
    hint: 'Runtime đã dừng tay máy an toàn. Kiểm tra policy-bridge còn chạy và cùng mạng, rồi kết nối lại.',
    severity: 'error',
  },
};

const train: Readonly<Record<TrainErrorCode, ErrorText>> = {
  'train.timeout_required': {
    title: 'Chưa đặt thời gian tối đa cho job train',
    hint: 'Thời gian tối đa của job train bị thiếu, không hợp lệ hoặc vượt mức Platform cho phép. Nhập lại thời gian trong giới hạn rồi tạo job.',
    severity: 'error',
  },
  'train.invalid_spec': {
    title: 'Thông số job train không hợp lệ',
    hint: 'Một ô trong form train có giá trị sai. Kiểm tra ô được đánh dấu rồi tạo job lại.',
    severity: 'error',
  },
  'train.unknown_flavor': {
    title: 'Không có loại máy đã chọn',
    hint: 'Loại máy này không có trong danh sách phần cứng của Hugging Face. Chọn loại máy khác trong danh sách rồi tạo job lại.',
    severity: 'error',
  },
  'train.namespace_mismatch': {
    title: 'Repo kết quả không thuộc tài khoản đang đăng nhập',
    hint: 'Platform chỉ đẩy model vào tài khoản hoặc tổ chức của phiên đăng nhập hiện tại. Đổi tên repo kết quả cho khớp rồi tạo job lại.',
    severity: 'error',
  },
  'train.token_expires_too_soon': {
    title: 'Phiên đăng nhập hết hạn trước khi job xong',
    hint: 'Nếu tạo job bây giờ, job sẽ không đẩy được model lên Hub. Đăng nhập Hugging Face lại rồi tạo job.',
    severity: 'error',
  },
  'train.job_not_found': {
    title: 'Không tìm thấy job train',
    hint: 'Job có thể đã bị xoá hoặc thuộc tài khoản khác. Tải lại danh sách job; nếu cần, tạo job mới.',
    severity: 'error',
  },
  'train.lerobot_version': {
    title: 'Job dùng sai phiên bản LeRobot',
    hint: 'Job tự dừng vì phiên bản LeRobot trong máy train khác bản Platform hỗ trợ. Tạo job lại; nếu lặp lại, gửi mã job cho nhóm phát triển.',
    severity: 'error',
  },
  'train.dataset_version': {
    title: 'Dataset không đúng định dạng LeRobot v3.0',
    hint: 'Job tự dừng vì dataset trên Hub không phải định dạng Platform ghi ra. Chọn dataset ghi bằng Platform hoặc chuyển dataset sang v3.0 rồi train lại.',
    severity: 'error',
  },
  'train.scripts_mismatch': {
    title: 'Kịch bản train không khớp bản của Platform',
    hint: 'Job tự dừng vì kịch bản tải về khác bản đã kiểm. Không có gì được train hay đẩy lên. Tải lại Platform rồi tạo job lại.',
    severity: 'error',
  },
  'train.train_failed': {
    title: 'Train bị lỗi',
    hint: 'Quá trình train trên Hugging Face dừng giữa chừng. Mở log của job để xem lỗi, rồi tạo job lại.',
    severity: 'error',
  },
  'train.export_failed': {
    title: 'Không xuất được model để chạy trên trình duyệt',
    hint: 'Train đã xong nhưng bước xuất ONNX lỗi hoặc kết quả lệch so với LeRobot, nên chưa chạy được trên trình duyệt. Gửi mã job cho nhóm phát triển.',
    severity: 'error',
  },
  'train.push_failed': {
    title: 'Không đẩy được model lên Hub',
    hint: 'Train đã xong nhưng bước đẩy kết quả lên Hugging Face lỗi. Kiểm tra quyền ghi vào repo kết quả, rồi tạo job lại.',
    severity: 'error',
  },
  'train.bad_response': {
    title: 'Hugging Face trả dữ liệu lạ',
    hint: 'Platform không đọc được phản hồi của Hugging Face. Thử lại sau ít phút; nếu lặp lại, xuất gói chẩn đoán và gửi cho nhóm phát triển.',
    severity: 'error',
  },
};

/** Toàn bộ bảng thông điệp. */
export const ERROR_TEXTS: Readonly<Partial<Record<ErrorCode, ErrorText>>> = {
  ...bus,
  ...hal,
  ...runtime,
  ...camera,
  ...dataset,
  ...hub,
  ...policy,
  ...train,
  ...studio,
};

/**
 * Mọi lỗi có `detail.action = 'unplug_power'` (trừ `runtime.estop_incomplete`, đã có câu riêng): Platform chưa
 * xác nhận torque đã tắt, ví dụ hết hạn giữ sau fault mà đọc lại torque vẫn bật.
 */
export const UNPLUG_POWER: ErrorText = {
  title: 'Chưa tắt được lực giữ. Ngắt nguồn servo ngay.',
  hint: 'Platform đã gửi lệnh tắt torque nhưng đọc lại vẫn thấy servo giữ lực hoặc không đọc được. Rút nguồn điện của tay máy (không chỉ rút USB), đỡ tay khi rút, rồi cắm lại và Đặt lại.',
  severity: 'error',
};

/** `bus.overheat` lúc vào phiên (`detail.temperatureC`): chưa bật torque, khác câu fault giữa phiên. */
const OVERHEAT_ENTRY: ErrorText = {
  title: 'Servo quá nóng, chưa vào phiên',
  hint: 'Platform đọc nhiệt độ trước khi bật torque và thấy servo từ 70 °C hoặc đang báo quá nhiệt, nên không bật torque. Để tay nghỉ cho servo nguội rồi thử lại.',
  severity: 'error',
};

/** `runtime.invalid_argument` khi fps và watchdog không hợp nhau (PLAN 3.6 điểm 7). */
const FPS_WATCHDOG: ErrorText = {
  title: 'Tần số điều khiển và watchdog không hợp nhau',
  hint: 'Với fps đã chọn, watchdog phải đủ dài cho ít nhất 5 chu kỳ cộng thời gian chờ servo. Giảm fps hoặc tăng watchdog trong cài đặt an toàn rồi bắt đầu lại.',
  severity: 'error',
};

/** `runtime.invalid_argument` với `detail.field = 'calibration'`: calibration sai loại hoặc sai số cho tay này (C5). */
const CALIBRATION_KIND: ErrorText = {
  title: 'Calibration không dùng được cho tay này',
  hint: 'File hoặc lệnh calibration không đúng loại tay đang nối (ví dụ file LeRobot cho Faibot M1, hay file của robot khác), hoặc có số sai. Calibration đang dùng được giữ nguyên. Calibrate lại tay này ở màn Calibrate.',
  severity: 'error',
};

/** `runtime.invalid_argument` với `detail.field = 'followerType'`: việc chưa làm được với loại follower này. */
const FOLLOWER_TYPE: ErrorText = {
  title: 'Việc này chưa làm được với robot đang nối',
  hint: 'Bản này chưa chạy được policy với Faibot M1 (chưa có model cho 15 khớp), chỉ với SO-101. Với Faibot M1, dùng màn Teleop hoặc Ghi dữ liệu.',
  severity: 'error',
};

/** `runtime.invalid_argument` với `detail.field = 'fault'`: runtime chưa có lỗi giả này. */
const SIM_FAULT_UNKNOWN: ErrorText = {
  title: 'Robot ảo chưa có lỗi giả này',
  hint: 'Bộ điều khiển đang chạy chưa giả lập được lỗi vừa chọn cho loại tay này. Chọn lỗi khác.',
  severity: 'warning',
};

/**
 * `hal.torque_on` khi nạp lại calibration định dạng riêng (Faibot M1) lúc servo đang giữ lực (`detail.role`,
 * `detail.motors`). Runtime giữ bản đang dùng và không tự tắt torque, vì tay sẽ rơi.
 */
function torqueOnReload(role: 'leader' | 'follower'): ErrorText {
  const who = role === 'leader' ? 'Tay leader' : 'Tay follower';
  return {
    title: `${who} đang giữ lực, chưa nạp lại calibration`,
    hint: 'Platform không tự tắt torque vì tay sẽ rơi theo trọng lực. Đỡ tay, tắt torque ở màn Kiểm tra rồi nạp lại file. Calibration đang dùng được giữ nguyên.',
    severity: 'error',
  };
}

/** `hub.missing_permission` khi thiếu quyền tạo job (`detail.missing` có `jobs.write`). */
const JOBS_PERMISSION: ErrorText = {
  title: 'Token chưa có quyền tạo job train',
  hint: 'Tạo token fine-grained mới cho tổ chức, bật quyền ghi repo và quyền Jobs (write), rồi dán lại ở màn Train. Đăng nhập OAuth thì đăng nhập lại và chấp thuận quyền Jobs.',
  severity: 'error',
};

/** `hal.lift_not_homed` lúc vào phiên, `detail.action = 'home_again'`: ngoài phiên không đọc lift nên mất gốc. */
const LIFT_HOME_AGAIN: ErrorText = {
  title: 'Lift cần về gốc lại cho phiên này',
  hint: 'Ngoài phiên Platform không đọc vị trí lift nên không còn biết độ cao. Phiên vẫn chạy, tay lái được; đế và lift khoá, chưa ghi được dữ liệu. Bấm Về gốc lift và chờ xong (lift hạ chậm tới công tắc dưới).',
  severity: 'warning',
};

/** Số giây của hạn trong `detail.timeoutMs`; vắng thì hạn nạp mặc định. */
function secondsOf(d: ContractError['detail'], fallbackMs: number): number {
  const ms = d?.['timeoutMs'];
  return Math.round((typeof ms === 'number' && ms > 0 ? ms : fallbackMs) / 1000);
}

/** `policy.timeout` với `detail.cmd = 'open'`: nạp model (session, warmup, tự kiểm) quá hạn, lần nạp đã bị huỷ. */
function policyLoadSlow(d: ContractError['detail']): ErrorText {
  return {
    title: 'Nạp policy quá lâu',
    hint: `Đã chờ ${secondsOf(d, POLICY_OPEN_TIMEOUT_MS)} giây mà model chưa nạp xong nên Platform đã huỷ lần nạp. Model lớn trên máy không có GPU nạp chậm: đóng bớt tab và ứng dụng nặng rồi bấm Nạp policy lần nữa, hoặc chạy policy-bridge trên máy có GPU.`,
    severity: 'error',
  };
}

/**
 * `policy.webgpu_unavailable` với `reason = 'too_slow'`: tự kiểm sau khi nạp không đạt ngưỡng chu kỳ cụm (ADR
 * 0013). Nêu EP, số đo và ngưỡng.
 */
function policyTooSlow(d: NonNullable<ContractError['detail']>): ErrorText {
  const ms = (k: string): string | null => {
    const v = d[k];
    return typeof v === 'number' && Number.isFinite(v) ? `${Math.round(v)} ms` : null;
  };
  const p95 = ms('p95Ms');
  const limit = ms('thresholdMs');
  const on = d['ep'] === 'wasm' ? 'CPU (wasm)' : d['ep'] === 'webgpu' ? 'GPU (WebGPU)' : 'máy này';
  const measured =
    p95 !== null && limit !== null
      ? `Suy luận một cụm action trên ${on} mất ${p95}, cần không quá ${limit} để tay máy không phải chờ giữa hai cụm.`
      : `Suy luận một cụm action trên ${on} chậm hơn ngưỡng để tay máy không phải chờ giữa hai cụm.`;
  return {
    title: 'Máy chạy policy quá chậm',
    hint: `${measured} Đóng bớt tab và ứng dụng nặng rồi nạp lại, hoặc chạy policy-bridge trên máy có GPU.`,
    severity: 'error',
  };
}

/** `runtime.rpc_timeout` của `loadPolicy`: chính bộ điều khiển không trả lời trong hạn nạp. */
function policyLoadNoReply(d: ContractError['detail']): ErrorText {
  return {
    title: 'Bộ điều khiển không trả lời khi nạp policy',
    hint: `Đã chờ ${secondsOf(d, LOAD_POLICY_RPC_TIMEOUT_MS)} giây. Tải lại trang rồi nạp lại policy; tay máy giữ nguyên vị trí khi mất lệnh.`,
    severity: 'error',
  };
}

/** `hal.lift_not_homed` lúc vào phiên, `detail.action = 'check_lift'`: lift im lặng hay mất nguồn. */
const LIFT_CHECK: ErrorText = {
  title: 'Không đọc được lift, đã bỏ gốc',
  hint: 'Servo lift không trả lời hoặc mất nguồn. Phiên vẫn chạy với đế và lift khoá. Kiểm tra cáp và nguồn của lift ở màn Kiểm tra, rồi về gốc lift lại.',
  severity: 'error',
};

/**
 * `hal.config_mismatch` với `detail.reason = 'm1_lite_mode_mismatch'`: chế độ chọn lúc kết nối Faibot M1 bản gọn lệch
 * phần cứng dò được trên bus (`detail.suggested_mode` là chế độ đúng; vắng khi chỉ thấy một phần bánh/lift). Plugin không
 * tự đổi chế độ.
 */
export const LITE_MODE_MISMATCH: Readonly<Record<'tram_ban' | 'di_dong', ErrorText>> = {
  tram_ban: {
    title: 'Robot này là trạm bàn, không phải robot di động',
    hint: 'Platform không thấy servo bánh và lift trên bus. Ngắt kết nối, chọn Trạm bàn ở mục Cấu hình rồi kết nối lại. Nếu trạm đang lắp trên đế, kiểm tra cáp và nguồn của đế và lift.',
    severity: 'error',
  },
  di_dong: {
    title: 'Robot này đang lắp trên đế, hãy chọn Robot di động',
    hint: 'Platform thấy servo bánh hoặc lift trên bus nên không kết nối ở chế độ trạm bàn (dataset sẽ thiếu đế và lift). Chọn Robot di động ở mục Cấu hình rồi kết nối lại, hoặc tháo trạm khỏi đế.',
    severity: 'error',
  },
};

/** Như trên nhưng chỉ thấy một phần bánh/lift: không đoán chế độ. */
const LITE_MOBILE_PARTIAL: ErrorText = {
  title: 'Thiếu một phần servo bánh hoặc lift',
  hint: 'Platform thấy một số servo của đế và lift nhưng không đủ. Kiểm tra cáp và nguồn của đế và lift, rồi kết nối lại. Nếu đang dùng trạm trên bàn, chọn Trạm bàn ở mục Cấu hình.',
  severity: 'error',
};

/**
 * `runtime.invalid_argument` với `detail.reason = 'm1_lite_camera_size'` lúc mở dataset Faibot M1 bản gọn: camera quy
 * ước (`detail.camera`) cho khung khác cỡ dataset cần (`wantWidth`×`wantHeight`).
 */
function liteCameraSize(d: Readonly<Record<string, unknown>>): ErrorText {
  const cam = typeof d['camera'] === 'string' ? d['camera'] : 'camera';
  const have = `${String(d['width'])}×${String(d['height'])}`;
  const want = `${String(d['wantWidth'])}×${String(d['wantHeight'])}`;
  return {
    title: `Camera ${cam} sai kích thước, chưa mở được dataset`,
    hint: `Camera ${cam} đang cho ảnh ${have}, dataset Faibot M1 bản gọn cần đúng ${want} cho cả ba camera forward, wrist_left, wrist_right. Chọn độ phân giải ${want} cho camera này ở màn Thiết bị (hoặc đổi sang camera hỗ trợ cỡ đó), chờ khung đầu tiên rồi mở dataset lại.`,
    severity: 'error',
  };
}

/** Tên tiếng Việt của quyền Hub (C10 `HUB_CAPABILITIES`). */
export const CAPABILITY_LABEL: Readonly<Record<string, string>> = {
  'repo.create': 'tạo repo',
  'repo.write': 'ghi repo',
  'jobs.write': 'tạo job (Jobs)',
};

/**
 * Thông điệp cho một lỗi có `detail`: chọn câu riêng khi chi tiết cho biết rõ hơn mã (ví dụ tham số sai
 * là fps hoặc watchdog). Không có câu riêng thì như `errorText(code)`.
 */
/** Tiêu đề lỗi trần ghép của M1 bản gọn (`detail.reason = 'm1_lite_coupled_limit'`). */
const COUPLED_TITLE = 'Tay máy đang gập quá trần ghép, chưa bật torque';

export function errorTextOf(e: Pick<ContractError, 'code' | 'detail'>): ErrorText {
  const d = e.detail;
  if (d?.['action'] === 'unplug_power' && e.code !== 'runtime.estop_incomplete')
    return UNPLUG_POWER;
  if (e.code === 'bus.overheat' && d !== undefined && 'temperatureC' in d) return OVERHEAT_ENTRY;
  if (e.code === 'hal.lift_not_homed' && d?.['action'] === 'home_again') return LIFT_HOME_AGAIN;
  if (e.code === 'policy.timeout' && d?.['cmd'] === 'open') return policyLoadSlow(d);
  if (e.code === 'policy.webgpu_unavailable' && d?.['reason'] === 'too_slow')
    return policyTooSlow(d);
  if (e.code === 'runtime.rpc_timeout' && d?.['method'] === 'loadPolicy')
    return policyLoadNoReply(d);
  if (e.code === 'hal.lift_not_homed' && d?.['action'] === 'check_lift') return LIFT_CHECK;
  // M1 bản gọn: tay vượt trần ghép lúc bật torque; thiết bị gửi câu tiếng Việt cụ thể (khớp nào, xuống dưới bao nhiêu độ).
  if (
    e.code === 'hal.out_of_soft_limits' &&
    d?.['reason'] === 'm1_lite_coupled_limit' &&
    typeof d['hint'] === 'string' &&
    d['hint'] !== ''
  ) {
    return { title: COUPLED_TITLE, hint: d['hint'], severity: 'error' };
  }
  if (e.code === 'hal.config_mismatch' && d?.['reason'] === 'm1_lite_mode_mismatch') {
    const sg = d['suggested_mode'];
    return sg === 'tram_ban' || sg === 'di_dong' ? LITE_MODE_MISMATCH[sg] : LITE_MOBILE_PARTIAL;
  }
  if (e.code === 'dataset.realtime') {
    const kind = d?.['kind'];
    if (typeof kind === 'string' && Object.hasOwn(REALTIME, kind))
      return REALTIME[kind as RealtimeKind];
  }
  // Runtime (C5 `startRecord`) ghi `datasetFps`, `sessionFps`; bản cũ của Platform ghi `field: 'recordFps'`.
  if (
    e.code === 'runtime.invalid_argument' &&
    d !== undefined &&
    (d['field'] === 'recordFps' || 'datasetFps' in d)
  ) {
    return RECORD_FPS;
  }
  if (e.code === 'runtime.invalid_argument' && d?.['reason'] === 'm1_lite_camera_size')
    return liteCameraSize(d);
  if (e.code === 'runtime.invalid_argument' && d?.['field'] === 'calibration')
    return CALIBRATION_KIND;
  if (e.code === 'runtime.invalid_argument' && d?.['field'] === 'followerType')
    return FOLLOWER_TYPE;
  if (e.code === 'runtime.invalid_argument' && d?.['field'] === 'fault') return SIM_FAULT_UNKNOWN;
  if (e.code === 'hal.torque_on' && (d?.['role'] === 'leader' || d?.['role'] === 'follower'))
    return torqueOnReload(d['role']);
  if (e.code === 'hub.missing_permission' && String(d?.['missing'] ?? '').includes('jobs.write'))
    return JOBS_PERMISSION;
  if (e.code === 'dataset.meta_invalid' && d?.['exists'] === true) return DATASET_EXISTS;
  if (e.code === 'dataset.meta_invalid' && d?.['field'] === 'repoId') return DATASET_NAME;
  if (e.code === 'runtime.invalid_state' && d?.['action'] === 'clear_open_dataset')
    return CLEAR_OPEN;
  if (e.code === 'runtime.invalid_state' && d?.['action'] === 'recover_open_dataset')
    return RECOVER_OPEN;
  if (e.code === 'dataset.state' && d?.['reason'] === 'locked') return DATASET_LOCKED;
  if (e.code === 'dataset.state' && d?.['reason'] === 'unknown_layout') return UNKNOWN_LAYOUT;
  if (e.code === 'dataset.state' && d?.['reason'] === 'exists') return DATASET_EXISTS;
  if (e.code === 'dataset.meta_invalid' && d?.['reason'] === 'resume_mismatch')
    return RESUME_MISMATCH;
  if (e.code === 'dataset.meta_invalid' && d?.['reason'] === 'missing_stats') return MISSING_STATS;
  if (e.code === 'dataset.state' && d?.['action'] === 'recover') return RECOVER_STATE;
  if (e.code === 'dataset.io' && d?.['reason'] === 'missing_files') return MISSING_FILES;
  if (e.code === 'dataset.io' && d?.['reason'] === 'corrupt') return datasetCorrupt(d);
  if (
    e.code === 'runtime.invalid_argument' &&
    d !== undefined &&
    ('watchdogMs' in d || 'fps' in d || d['field'] === 'watchdogMs' || d['field'] === 'fps')
  ) {
    return FPS_WATCHDOG;
  }
  return errorText(e.code);
}

/** Thông điệp cho một mã lỗi; mã chưa có trong bảng vẫn ra câu tiếng Việt kèm mã để tra. */
export function errorText(code: ErrorCode): ErrorText {
  return (
    ERROR_TEXTS[code] ?? {
      title: 'Có lỗi chưa có mô tả',
      hint: `Mã lỗi ${code}. Xuất gói chẩn đoán và gửi cho nhóm phát triển.`,
      severity: 'error',
    }
  );
}
