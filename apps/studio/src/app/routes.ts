// SPDX-License-Identifier: Apache-2.0
// Tám màn của Platform theo ARCHITECTURE §1. Đường dẫn tiếng Việt không dấu; thứ tự là thứ tự làm việc.

/** Một màn hình. */
export interface Screen {
  readonly path: string;
  readonly title: string;
  /** Một câu dưới tiêu đề: màn này để làm gì. */
  readonly summary: string;
  readonly empty: {
    readonly title: string;
    readonly body: string;
    /** Bước cần làm trước, nếu có: dẫn sang màn khác. */
    readonly next?: { readonly path: string; readonly label: string };
  };
}

export const SCREENS = [
  {
    path: '/thiet-bi',
    title: 'Thiết bị',
    summary: 'Kết nối tay leader, tay follower và camera với máy.',
    empty: {
      title: 'Chưa có thiết bị nào',
      body: 'Cắm cáp USB của tay leader và tay follower vào máy. Chưa có kit thì dùng robot ảo để làm quen với các bước.',
    },
  },
  {
    path: '/kiem-tra',
    title: 'Kiểm tra',
    summary: 'Đọc ID, điện áp, nhiệt độ và lỗi của từng servo trước khi chạy.',
    empty: {
      title: 'Chưa có thiết bị để kiểm tra',
      body: 'Kết nối ít nhất một tay máy, Platform sẽ quét các servo trên bus và báo servo nào cần xử lý.',
      next: { path: '/thiet-bi', label: 'Kết nối thiết bị' },
    },
  },
  {
    path: '/calibrate',
    title: 'Calibrate',
    summary: 'Đo hành trình từng khớp và lưu file calibration dùng được với LeRobot 0.6.1.',
    empty: {
      title: 'Chưa có tay máy để calibrate',
      body: 'Kết nối và kiểm tra tay máy trước. File calibration xuất ra dùng được ngay với LeRobot.',
      next: { path: '/kiem-tra', label: 'Kiểm tra servo' },
    },
  },
  {
    path: '/teleop',
    title: 'Teleop',
    summary: 'Điều khiển tay follower bằng tay leader, xem hai tay khớp nhau tới đâu.',
    empty: {
      title: 'Cần một tay leader và một tay follower đã calibrate',
      body: 'Teleop chỉ bắt đầu khi cả hai tay đã có file calibration. Nút Dừng khẩn luôn ở góc trên.',
      next: { path: '/calibrate', label: 'Calibrate tay máy' },
    },
  },
  {
    path: '/ghi-du-lieu',
    title: 'Ghi dữ liệu',
    summary: 'Ghi từng episode gồm khớp và camera theo định dạng LeRobotDataset v3.',
    empty: {
      title: 'Chưa có phiên ghi',
      body: 'Dữ liệu lưu ngay trên máy này, trong bộ nhớ của trình duyệt. Khi ghi xong mới tải lên Hugging Face.',
      next: { path: '/teleop', label: 'Thử teleop trước' },
    },
  },
  {
    path: '/dataset',
    title: 'Dataset',
    summary: 'Xem lại episode, loại episode hỏng và tải dataset lên Hugging Face.',
    empty: {
      title: 'Chưa có dataset nào trên máy này',
      body: 'Dataset ghi ở màn Ghi dữ liệu sẽ hiện ở đây.',
      next: { path: '/ghi-du-lieu', label: 'Ghi dữ liệu' },
    },
  },
  {
    path: '/train',
    title: 'Train',
    summary: 'Train policy trên Hugging Face Jobs bằng tài khoản của lab, theo dõi log và chi phí.',
    empty: {
      title: 'Chưa có lượt train',
      body: 'Cần một dataset đã tải lên Hugging Face. Platform báo trước thời gian và chi phí ước tính trước khi chạy.',
      next: { path: '/dataset', label: 'Xem dataset' },
    },
  },
  {
    path: '/chay',
    title: 'Chạy',
    summary: 'Chạy policy đã train trên tay follower, có lớp an toàn giữ biên khớp.',
    empty: {
      title: 'Chưa có policy để chạy',
      body: 'Chọn một model đã train xong. Lần đầu nên chạy trên robot ảo trước khi chạy trên tay thật.',
      next: { path: '/train', label: 'Train policy' },
    },
  },
] as const satisfies readonly Screen[];

export const HOME_PATH = SCREENS[0].path;

/** Tìm màn theo đường dẫn; bỏ dấu `/` cuối. */
export function findScreen(pathname: string): Screen | undefined {
  const p = pathname.length > 1 ? pathname.replace(/\/+$/, '') : pathname;
  return SCREENS.find((s) => s.path === p);
}
