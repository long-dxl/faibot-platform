// SPDX-License-Identifier: Apache-2.0
// Policy mẫu của bản dùng thử: model tí hon cùng chữ ký ACT (`tools/export-onnx/tiny`, không có trọng số học, chỉ lắc
// nhẹ quanh tư thế hiện tại), đóng kèm bản build ở `demo/policy-mau/`. `sampleFetch` trả lời đúng ba lời gọi mà màn Chạy
// dùng để tải model (revision, paths-info, resolve) bằng file cùng origin; mọi URL khác bị từ chối, không ra mạng.
import type { FetchFn } from '../run/run-store.ts';

/** Tên repo hiển thị của policy mẫu (không có trên Hugging Face). */
export const SAMPLE_REPO = 'faibotic/policy-mau';

/** Mã giữ chỗ làm khoá cache; đổi khi đổi file policy mẫu. */
export const SAMPLE_REVISION = '0000000000000000000000000000000000000001';

const FILES = ['model.onnx', 'model.policy.json'] as const;

/** Gốc giả của Hub cho `RunController` (cùng origin; không có máy chủ nào ở đây). */
export function sampleHubUrl(origin: string, base: string): string {
  return `${origin}${base.replace(/\/+$/, '')}/demo/hub`;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

/**
 * `fetch` của màn Chạy trong bản dùng thử. `hubUrl`: gốc giả (`sampleHubUrl`); `assets`: thư mục chứa file mẫu
 * (`<base>demo/policy-mau`); `get`: `fetch` thật, chỉ được gọi với URL dưới `assets`.
 */
export function sampleFetch(hubUrl: string, assets: string, get: FetchFn): FetchFn {
  const file = (name: string, init?: RequestInit): Promise<Response> =>
    get(`${assets}/${name}`, init?.signal ? { signal: init.signal } : {});
  return async (url, init) => {
    if (!url.startsWith(`${hubUrl}/`))
      return json({ error: 'bản dùng thử không gọi ra ngoài' }, 403);
    const path = url.slice(hubUrl.length);
    const method = (init?.method ?? 'GET').toUpperCase();
    if (method === 'GET' && path === `/api/models/${SAMPLE_REPO}/revision/main`)
      return json({ sha: SAMPLE_REVISION });
    if (method === 'POST' && path === `/api/models/${SAMPLE_REPO}/paths-info/${SAMPLE_REVISION}`) {
      const res = await file('model.onnx', init);
      if (!res.ok) return json({ error: 'thiếu policy mẫu' }, 404);
      const size = (await res.arrayBuffer()).byteLength;
      return json([{ path: 'model.onnx', type: 'file', size }]);
    }
    const prefix = `/${SAMPLE_REPO}/resolve/${SAMPLE_REVISION}/`;
    if (method === 'GET' && path.startsWith(prefix)) {
      const name = path.slice(prefix.length);
      if ((FILES as readonly string[]).includes(name)) return file(name, init);
    }
    return json({ error: 'không có trong bản dùng thử' }, 404);
  };
}
