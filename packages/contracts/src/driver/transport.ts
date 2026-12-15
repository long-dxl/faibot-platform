// SPDX-License-Identifier: Apache-2.0
// C1. Lớp truyền byte nối tiếp. Chỉ `feetech` dùng `SerialTransport`; giả lập chỉ thay lớp này.
// `SerialPeer` là đầu bên kia của dây trong bản giả: `sim` cài, `transport` nhận qua tiêm phụ thuộc,
// nên hai gói không import nhau.

/** Loại transport: WebSerial thật, bản giả cho test và twin, hoặc Node serialport (về sau). */
export type TransportKind = 'webserial' | 'fake' | 'node';

/** Tham số mở cổng. STS3215 mặc định 1.000.000 baud. */
export interface SerialOpenOptions {
  readonly baudRate: number;
}

/** Cổng nối tiếp ở mức byte; mọi phương thức chạy được trong Dedicated Worker. */
export interface SerialTransport {
  readonly kind: TransportKind;
  /** Mở cổng; gọi lần hai khi đang mở thì ném lỗi. */
  open(o: SerialOpenOptions): Promise<void>;
  /** Ghi toàn bộ `bytes`; trả về khi đã giao xong cho lớp dưới. */
  write(bytes: Uint8Array): Promise<void>;
  /** Đọc tối đa `maxBytes` byte đang có; chờ tối đa `timeoutMs`; hết giờ thì trả mảng rỗng, không ném lỗi. */
  read(maxBytes: number, timeoutMs: number): Promise<Uint8Array>;
  /**
   * Bỏ mọi byte đã nhận mà chưa đọc, gọi trước mỗi lần gửi lệnh. Đây là lựa chọn của Faibotic:
   * `clearPort` của SDK Feetech là `flush()` của pyserial (chờ ghi hết, không bỏ byte đầu vào).
   * T1.3 phải chứng minh lựa chọn này không làm lệch byte trên dây so với LeRobot Python.
   */
  discardInput(): Promise<void>;
  /** Đóng cổng; gọi khi đã đóng thì không làm gì. */
  close(): Promise<void>;
}

/** Thiết bị ở đầu bên kia của dây, dùng cho bản giả (`FakeSerialTransport` ↔ `VirtualStsBus`). */
export interface SerialPeer {
  /** Host gửi byte tới thiết bị. */
  hostWrite(bytes: Uint8Array): void;
  /** Lấy tối đa `maxBytes` byte thiết bị đã gửi về tính đến thời điểm `now()`; chưa có thì mảng rỗng. */
  hostRead(maxBytes: number): Uint8Array;
  /** Bỏ mọi byte thiết bị đã gửi mà host chưa đọc. */
  hostDiscard(): void;
  /** Chờ tới khi có byte để đọc hoặc hết `ms`. Đồng hồ giả thì tua ngay, không chờ thật. */
  waitReadable(ms: number): Promise<void>;
  /** Thời điểm hiện tại theo đồng hồ của thiết bị (ms). */
  now(): number;
}
