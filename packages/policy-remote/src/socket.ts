// SPDX-License-Identifier: Apache-2.0
// Lớp mỏng quanh `WebSocket` của trình duyệt (và Node ≥ 22) để `RemotePolicyRuntime` test được bằng socket giả.

/** Socket đã mở hoặc đang mở. */
export interface BridgeSocket {
  send(data: string | Uint8Array): void;
  /** Đóng; `code` 1000 hoặc 4000–4999. */
  close(code?: number): void;
}

/** Sự kiện của socket. Sau `onClose` không có sự kiện nào nữa. */
export interface BridgeSocketHandlers {
  onOpen(): void;
  onMessage(data: string | Uint8Array): void;
  onClose(code: number): void;
}

/** Tạo socket tới `url`; lỗi mở kết nối báo bằng `onClose`. Không gọi handler đồng bộ ngay trong lúc tạo. */
export type SocketFactory = (url: string, handlers: BridgeSocketHandlers) => BridgeSocket;

/** Socket thật bằng `WebSocket` toàn cục. */
export const webSocketFactory: SocketFactory = (url, h) => {
  let ws: WebSocket;
  try {
    ws = new WebSocket(url);
  } catch {
    // URL bị từ chối ngay (một số trình duyệt ném `SecurityError` khi `connect-src` chặn): báo như không nối được,
    // bất đồng bộ như hợp đồng `SocketFactory`, mã 1006 như khi trình duyệt chặn sau khi tạo.
    return refusedSocket(h);
  }
  ws.binaryType = 'arraybuffer';
  let closed = false;
  const fireClose = (code: number): void => {
    if (closed) return;
    closed = true;
    h.onClose(code);
  };
  ws.addEventListener('open', () => {
    if (!closed) h.onOpen();
  });
  ws.addEventListener('message', (ev: MessageEvent<unknown>) => {
    if (closed) return;
    if (typeof ev.data === 'string') h.onMessage(ev.data);
    else if (ev.data instanceof ArrayBuffer) h.onMessage(new Uint8Array(ev.data));
  });
  ws.addEventListener('close', (ev: CloseEvent) => {
    fireClose(ev.code);
  });
  return {
    send: (data) => {
      ws.send(typeof data === 'string' ? data : (data as Uint8Array<ArrayBuffer>));
    },
    close: (code = 1000) => {
      // Báo đóng ngay, không chờ bắt tay đóng: bên dùng cần biết mất kết nối trong vài ms (T6.4).
      try {
        ws.close(code);
      } finally {
        fireClose(code);
      }
    },
  };
};

/** Socket không bao giờ mở: báo `onClose(1006)` ở tick sau, hoặc ngay khi bên dùng `close` trước đó. */
function refusedSocket(h: BridgeSocketHandlers): BridgeSocket {
  let closed = false;
  const fireClose = (code: number): void => {
    if (closed) return;
    closed = true;
    h.onClose(code);
  };
  setTimeout(() => fireClose(1006), 0);
  return {
    send: () => {
      throw new Error('socket chưa mở');
    },
    close: (code = 1000) => fireClose(code),
  };
}
