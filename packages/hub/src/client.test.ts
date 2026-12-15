// SPDX-License-Identifier: Apache-2.0
// T3.8: mất mạng giữa upload thì làm lại được, không mất dữ liệu; tải file từ repo riêng tư.
// Chạy `commitIter` thật của `@huggingface/hub` trên Hub giả (file thường + LFS kiểu basic).
import { describe, expect, it } from 'vitest';
import { createHubAuth } from './auth.ts';
import { createHubClient } from './client.ts';
import type { HubAuth, PkceStore, UploadFile, UploadProgress } from './contracts.ts';
import { HubError } from './errors.ts';
import { FAKE_HUB_URL, FakeHub } from './testing/fake-hub.ts';

const ORG_TOKEN = 'hf_orgBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB';
const OAUTH_TOKEN = 'hf_oauthAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
const REPO = { type: 'dataset' as const, name: 'lab/so101-pick' };

const noStore: PkceStore = { get: () => null, set: () => undefined, remove: () => undefined };

function bytes(n: number, seed: number): Uint8Array {
  const out = new Uint8Array(n);
  let x = seed >>> 0 || 1;
  for (let i = 0; i < n; i++) {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    out[i] = x & 0xff;
  }
  return out;
}

/** Bố cục giống dataset v3: meta nhỏ (file thường), parquet và mp4 lớn hơn (LFS). */
function datasetFiles(): Map<string, Uint8Array> {
  return new Map([
    ['meta/info.json', new TextEncoder().encode('{"codebase_version":"v3.0"}')],
    ['meta/stats.json', new TextEncoder().encode('{}')],
    ['data/chunk-000/file-000.parquet', bytes(5000, 1)],
    ['videos/observation.images.up/chunk-000/file-000.mp4', bytes(9000, 2)],
    ['videos/observation.images.side/chunk-000/file-000.mp4', bytes(7000, 3)],
  ]);
}

function asUpload(files: Map<string, Uint8Array>): UploadFile[] {
  return [...files].map(([path, b]) => ({ path, content: new Blob([b.slice()]) }));
}

async function orgSetup(): Promise<{ hub: FakeHub; auth: HubAuth }> {
  const hub = new FakeHub();
  hub.addOrg('lab', ['alice']);
  hub.addToken(ORG_TOKEN, {
    user: 'alice',
    role: 'fineGrained',
    scoped: [{ org: 'lab', permissions: ['repo.write', 'job.write'] }],
  });
  const auth = createHubAuth({
    clientId: 'c',
    pkceStore: noStore,
    hubUrl: FAKE_HUB_URL,
    fetch: hub.fetch,
  });
  await auth.useOrgToken(ORG_TOKEN, 'lab');
  return { hub, auth };
}

function client(
  hub: FakeHub,
  auth: HubAuth,
  extra: { maxRetries?: number; maxFilesPerCommit?: number } = {},
) {
  return createHubClient({
    auth,
    hubUrl: FAKE_HUB_URL,
    fetch: hub.fetch,
    sleep: () => Promise.resolve(),
    ...extra,
  });
}

function expectSame(hub: FakeHub, files: Map<string, Uint8Array>): void {
  for (const [path, b] of files) expect(hub.file('dataset', REPO.name, path), path).toEqual(b);
}

describe('upload', () => {
  it('upload trọn vẹn: đúng từng byte, file lớn qua LFS, tiến độ tới done', async () => {
    const { hub, auth } = await orgSetup();
    const files = datasetFiles();
    const progress: UploadProgress[] = [];
    const r = await client(hub, auth).upload({
      repo: REPO,
      files: asUpload(files),
      commitMessage: 'Thêm 1 episode',
      onProgress: (p) => progress.push(p),
    });
    expect(r).toMatchObject({ uploadedFiles: 5, skippedFiles: 0, retries: 0 });
    expect(r.commits).toHaveLength(1);
    expectSame(hub, files);
    expect(hub.lfsBytesReceived).toBe(21000);
    const last = progress.at(-1);
    expect(last?.phase).toBe('done');
    expect(last?.bytesDone).toBe(last?.bytesTotal);
  });

  it('mất mạng khi PUT file LFS: tự thử lại, chỉ gửi lại phần chưa có, dữ liệu đủ', async () => {
    const { hub, auth } = await orgSetup();
    const files = datasetFiles();
    let puts = 0;
    hub.faults.push({
      match: (m, u) => m === 'PUT' && u.hostname.startsWith('storage') && ++puts === 2,
      when: 'before',
      times: 1,
    });
    const r = await client(hub, auth).upload({
      repo: REPO,
      files: asUpload(files),
      commitMessage: 'm',
    });
    expect(r.retries).toBe(1);
    expectSame(hub, files);
    // Object đã PUT xong ở lần đầu không gửi lại: tổng byte nhận đúng bằng tổng file LFS.
    expect(hub.lfsBytesReceived).toBe(21000);
    expect(hub.commitCount('dataset', REPO.name)).toBe(1);
  });

  it('Hub trả 503 rồi 429: thử lại; 402/403 thì không thử lại', async () => {
    const { hub, auth } = await orgSetup();
    const files = datasetFiles();
    const isCommit = (m: string, u: URL): boolean =>
      m === 'POST' && u.pathname.endsWith('/commit/main');
    hub.faults.push({ match: isCommit, when: 'status', status: 503, times: 1 });
    hub.faults.push({ match: isCommit, when: 'status', status: 429, times: 1 });
    const r = await client(hub, auth).upload({
      repo: REPO,
      files: asUpload(files),
      commitMessage: 'm',
    });
    expect(r.retries).toBe(2);
    expectSame(hub, files);

    hub.faults.push({
      match: (_m, u) => u.pathname.endsWith('/paths-info/main'),
      when: 'status',
      status: 402,
      times: 5,
    });
    let err: HubError | null = null;
    try {
      await client(hub, auth).upload({ repo: REPO, files: asUpload(files), commitMessage: 'm' });
    } catch (e) {
      err = e as HubError;
    }
    expect(err?.code).toBe('hub.payment_required');
    expect(err?.retryable).toBe(false);
  });

  it('commit đã vào Hub nhưng mất phản hồi: thử lại không tạo commit trùng', async () => {
    const { hub, auth } = await orgSetup();
    const files = datasetFiles();
    hub.faults.push({
      match: (m, u) => m === 'POST' && u.pathname.endsWith('/commit/main'),
      when: 'after',
      times: 1,
    });
    const r = await client(hub, auth).upload({
      repo: REPO,
      files: asUpload(files),
      commitMessage: 'm',
    });
    expect(r.retries).toBe(1);
    expect(r.uploadedFiles).toBe(5);
    expect(hub.commitCount('dataset', REPO.name)).toBe(1);
    expectSame(hub, files);
  });

  it('hết lượt thử: báo lỗi làm lại được; gọi lại sau đó chỉ gửi phần còn thiếu', async () => {
    const { hub, auth } = await orgSetup();
    const files = datasetFiles();
    let commits = 0;
    hub.faults.push({
      match: (m, u) => m === 'POST' && u.pathname.endsWith('/commit/main') && ++commits >= 2,
      when: 'before',
      times: 100,
    });
    const c = client(hub, auth, { maxRetries: 2, maxFilesPerCommit: 2 });
    let err: unknown;
    try {
      await c.upload({ repo: REPO, files: asUpload(files), commitMessage: 'm' });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(HubError);
    expect((err as HubError).code).toBe('hub.network');
    expect((err as HubError).retryable).toBe(true);
    expect(hub.commitCount('dataset', REPO.name)).toBe(1); // nhóm đầu (2 file) đã an toàn

    hub.faults.length = 0; // có mạng lại
    const r = await c.upload({ repo: REPO, files: asUpload(files), commitMessage: 'm' });
    expect(r.skippedFiles).toBe(2);
    expect(r.uploadedFiles).toBe(3);
    expectSame(hub, files);
  });

  it('gọi lại khi mọi file đã có: không commit, không gửi byte', async () => {
    const { hub, auth } = await orgSetup();
    const files = datasetFiles();
    const c = client(hub, auth);
    await c.upload({ repo: REPO, files: asUpload(files), commitMessage: 'm' });
    const before = hub.lfsBytesReceived + hub.inlineBytesReceived;
    const r = await c.upload({ repo: REPO, files: asUpload(files), commitMessage: 'm' });
    expect(r).toEqual({ commits: [], uploadedFiles: 0, skippedFiles: 5, retries: 0 });
    expect(hub.lfsBytesReceived + hub.inlineBytesReceived).toBe(before);
  });

  it('file đổi nội dung cùng cỡ: được gửi lại', async () => {
    const { hub, auth } = await orgSetup();
    const files = datasetFiles();
    const c = client(hub, auth);
    await c.upload({ repo: REPO, files: asUpload(files), commitMessage: 'm' });
    files.set('data/chunk-000/file-000.parquet', bytes(5000, 99));
    files.set('meta/stats.json', new TextEncoder().encode('{"'));
    const r = await c.upload({ repo: REPO, files: asUpload(files), commitMessage: 'm' });
    expect(r).toMatchObject({ uploadedFiles: 2, skippedFiles: 3 });
    expectSame(hub, files);
  });

  it('huỷ giữa chừng: hub.aborted', async () => {
    const { hub, auth } = await orgSetup();
    const ctl = new AbortController();
    ctl.abort();
    let code = '';
    try {
      await client(hub, auth).upload({
        repo: REPO,
        files: asUpload(datasetFiles()),
        commitMessage: 'm',
        signal: ctl.signal,
      });
    } catch (e) {
      code = (e as HubError).code;
    }
    expect(code).toBe('hub.aborted');
  });

  it('token OAuth dưới namespace tổ chức: 403 → hub.forbidden_namespace', async () => {
    const hub = new FakeHub();
    hub.addOrg('lab', ['alice']);
    hub.addToken(OAUTH_TOKEN, {
      user: 'alice',
      role: 'oauth',
      scopes: ['contribute-repos', 'jobs'],
    });
    const auth = createHubAuth({
      clientId: 'c',
      pkceStore: memStore(),
      hubUrl: FAKE_HUB_URL,
      fetch: hub.fetch,
    });
    const url = await auth.beginOAuth({ redirectUrl: 'http://localhost/cb' });
    await auth.completeOAuth(hub.approve(url, OAUTH_TOKEN));
    let code = '';
    try {
      await client(hub, auth).upload({
        repo: REPO,
        files: asUpload(datasetFiles()),
        commitMessage: 'm',
      });
    } catch (e) {
      code = (e as HubError).code;
    }
    expect(code).toBe('hub.forbidden_namespace');
    // Dưới namespace cá nhân thì được.
    const r = await client(hub, auth).upload({
      repo: { type: 'dataset', name: 'alice/d' },
      files: asUpload(datasetFiles()),
      commitMessage: 'm',
    });
    expect(r.uploadedFiles).toBe(5);
  });

  it('chưa đăng nhập: hub.not_signed_in; đường dẫn sai: hub.invalid_argument', async () => {
    const hub = new FakeHub();
    const auth = createHubAuth({
      clientId: 'c',
      pkceStore: noStore,
      hubUrl: FAKE_HUB_URL,
      fetch: hub.fetch,
    });
    const codes: string[] = [];
    for (const files of [asUpload(datasetFiles()), [{ path: '../x', content: new Blob(['a']) }]]) {
      try {
        await client(hub, auth).upload({ repo: REPO, files, commitMessage: 'm' });
      } catch (e) {
        codes.push((e as HubError).code);
      }
    }
    expect(codes).toEqual(['hub.not_signed_in', 'hub.invalid_argument']);
  });
});

describe('download', () => {
  it('tải file từ repo riêng tư bằng token; không token thì không tải được', async () => {
    const { hub, auth } = await orgSetup();
    const onnx = bytes(4096, 7);
    hub.seedRepo('model', 'lab/act-so101', true, { 'model.onnx': onnx });
    const c = client(hub, auth);
    const blob = await c.download({ type: 'model', name: 'lab/act-so101' }, 'model.onnx');
    expect(new Uint8Array(await blob.arrayBuffer())).toEqual(onnx);

    const anon = await hub.fetch(`${FAKE_HUB_URL}/lab/act-so101/resolve/main/model.onnx`);
    expect(anon.status).toBe(401);
    auth.logout();
    let code = '';
    try {
      await c.download({ type: 'model', name: 'lab/act-so101' }, 'model.onnx');
    } catch (e) {
      code = (e as HubError).code;
    }
    expect(code).toBe('hub.not_signed_in');
  });

  it('mất mạng khi tải: lỗi làm lại được, không chứa token', async () => {
    const { hub, auth } = await orgSetup();
    hub.seedRepo('dataset', 'lab/d', true, { 'a.bin': bytes(10, 1) });
    hub.faults.push({
      match: (_m, u) => u.pathname.includes('/resolve/'),
      when: 'before',
      times: 1,
    });
    const c = client(hub, auth);
    let err: HubError | null = null;
    try {
      await c.download({ type: 'dataset', name: 'lab/d' }, 'a.bin');
    } catch (e) {
      err = e as HubError;
    }
    expect(err?.code).toBe('hub.network');
    expect(err?.retryable).toBe(true);
    expect(String(err?.message)).not.toContain(ORG_TOKEN);
    expect((await c.download({ type: 'dataset', name: 'lab/d' }, 'a.bin')).size).toBe(10);
  });
});

function memStore(): PkceStore {
  const m = new Map<string, string>();
  return {
    get: (k) => m.get(k) ?? null,
    set: (k, v) => void m.set(k, v),
    remove: (k) => void m.delete(k),
  };
}
