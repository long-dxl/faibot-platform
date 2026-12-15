// SPDX-License-Identifier: Apache-2.0
// WP-503, PLAN mục 3.10: main tải model vào Cache Storage theo commit (luồng, tiến độ, giữ một model); worker
// chỉ mở từ cache (`not_cached` khi chưa có), không gọi mạng.
import * as ort from 'onnxruntime-web';
import { describe, expect, it } from 'vitest';
import { PolicyError } from '../errors.ts';
import {
  MemCaches,
  REPO,
  SHA_A,
  SHA_B,
  codeOf,
  fakeHub,
  tinyFiles,
  tinyModel,
  tinySpec,
} from '../testing/fakes.ts';
import {
  MAX_MODEL_BYTES,
  MODEL_FILE,
  parsePathsInfo,
  POLICY_CACHE_PREFIX,
  SPEC_FILE,
  cachedModelSource,
  downloadModelToCache,
  policyCacheName,
  type ModelProgress,
} from './model-cache.ts';
import { OnnxPolicyRuntime, expectedInputs } from './onnx-policy.ts';
import { ortWebBackend } from './ort-web.ts';

const base = { repo: REPO, revision: SHA_A };

describe('downloadModelToCache (main)', () => {
  it('lần đầu tải chữ ký rồi model, báo tiến độ tăng dần, lưu cache; lần sau không gọi mạng', async () => {
    const caches = new MemCaches();
    const hub = fakeHub(tinyFiles);
    const progress: ModelProgress[] = [];
    const r = await downloadModelToCache({
      ...base,
      caches,
      fetch: hub.fetch,
      onProgress: (p) => progress.push(p),
    });
    expect(r).toEqual({ spec: tinySpec, modelBytes: tinyModel.length, fromCache: false });
    expect(hub.calls).toEqual([
      `https://huggingface.co/${REPO}/resolve/${SHA_A}/${SPEC_FILE}`,
      `https://huggingface.co/api/models/${REPO}/paths-info/${SHA_A}`,
      `https://huggingface.co/${REPO}/resolve/${SHA_A}/${MODEL_FILE}`,
    ]);
    expect(progress.length).toBeGreaterThan(2);
    expect(progress.at(-1)).toEqual({
      file: MODEL_FILE,
      loaded: tinyModel.length,
      total: tinyModel.length,
      fromCache: false,
    });
    for (let i = 1; i < progress.length; i++)
      expect(progress[i]!.loaded).toBeGreaterThanOrEqual(progress[i - 1]!.loaded);

    const again: ModelProgress[] = [];
    const r2 = await downloadModelToCache({
      ...base,
      caches,
      fetch: hub.fetch,
      onProgress: (p) => again.push(p),
    });
    expect(r2).toEqual({ spec: tinySpec, modelBytes: tinyModel.length, fromCache: true });
    expect(again).toEqual([
      { file: MODEL_FILE, loaded: tinyModel.length, total: tinyModel.length, fromCache: true },
    ]);
    expect(hub.calls).toHaveLength(3);
  });

  it('giữ một model: tải commit mới thì xoá cache cũ, không đụng cache khác', async () => {
    const caches = new MemCaches();
    await caches.open('studio-assets');
    const hub = fakeHub(tinyFiles);
    await downloadModelToCache({ ...base, caches, fetch: hub.fetch });
    await downloadModelToCache({ ...base, revision: SHA_B, caches, fetch: hub.fetch });
    expect((await caches.keys()).sort()).toEqual([policyCacheName(REPO, SHA_B), 'studio-assets']);
    expect(POLICY_CACHE_PREFIX).toBe('faibotic-policy:');
  });

  it('cache dở (có model, thiếu chữ ký) hoặc chữ ký hỏng: coi là chưa có, tải lại', async () => {
    for (const spec of [null, '{"policyType": "act", ', '{"policyType": 1}']) {
      const caches = new MemCaches();
      const hub = fakeHub(tinyFiles);
      await downloadModelToCache({ ...base, caches, fetch: hub.fetch });
      const c = await caches.open(policyCacheName(REPO, SHA_A));
      const entries = caches.store.get(policyCacheName(REPO, SHA_A))!;
      const specKey = [...entries.keys()].find((k) => k.endsWith(SPEC_FILE))!;
      if (spec === null) entries.delete(specKey);
      else await c.put(specKey, new Response(spec));
      const r = await downloadModelToCache({ ...base, caches, fetch: hub.fetch });
      expect(r.fromCache).toBe(false);
      expect(r.spec).toEqual(tinySpec);
      expect(hub.calls).toHaveLength(6);
    }
  });

  it('repo sai, revision không phải commit: policy.load_failed trước mọi IO', async () => {
    const hub = fakeHub(tinyFiles);
    for (const bad of [
      { repo: 'x', revision: SHA_A },
      { repo: REPO, revision: 'main' },
    ]) {
      const e = await downloadModelToCache({
        ...bad,
        caches: new MemCaches(),
        fetch: hub.fetch,
      }).catch((x: unknown) => x);
      expect(e).toMatchObject({ code: 'policy.load_failed' });
    }
    expect(hub.calls).toEqual([]);
  });

  it('404, thiếu byte, đứt mạng, chữ ký hỏng: lỗi có mã, không để lại cache của commit', async () => {
    const cases: [ReturnType<typeof fakeHub>, string, boolean | undefined][] = [
      [fakeHub({ [SPEC_FILE]: tinyFiles[SPEC_FILE]! }), 'policy.load_failed', false],
      [fakeHub(tinyFiles, { lie: tinyModel.length + 10 }), 'policy.load_failed', true],
      [fakeHub(tinyFiles, { cutAfter: tinyModel.length >> 1 }), 'policy.load_failed', true],
      [
        fakeHub({ ...tinyFiles, [SPEC_FILE]: new TextEncoder().encode('{"policyType":1}') }),
        'policy.unsupported_model',
        undefined,
      ],
    ];
    for (const [hub, code, retryable] of cases) {
      const caches = new MemCaches();
      const e = await downloadModelToCache({ ...base, caches, fetch: hub.fetch }).catch(
        (x: unknown) => x,
      );
      expect(e).toBeInstanceOf(PolicyError);
      expect((e as PolicyError).code).toBe(code);
      if (retryable !== undefined) expect((e as PolicyError).retryable).toBe(retryable);
      expect((e as PolicyError).detail['reason']).not.toBe('cache_write');
      expect(caches.store.get(policyCacheName(REPO, SHA_A))?.size ?? 0).toBe(0);
    }
  });

  it('cache.put lỗi (QuotaExceededError): load_failed cache_write, xoá cache dở, giữ cache khác', async () => {
    for (const nth of [1, 2]) {
      const caches = new MemCaches();
      await caches.open('studio-assets');
      caches.failPut = (_req, n) => {
        if (n !== nth) return null;
        const e = new Error('quota');
        e.name = 'QuotaExceededError';
        return e;
      };
      const e = await downloadModelToCache({
        ...base,
        caches,
        fetch: fakeHub(tinyFiles).fetch,
      }).catch((x: unknown) => x);
      expect(e).toMatchObject({
        code: 'policy.load_failed',
        detail: { reason: 'cache_write', error: 'QuotaExceededError' },
      });
      expect(await caches.keys()).toEqual(['studio-assets']);
    }
  });

  it('trần byte (ngưỡng tạm 200 MB): content-length vượt thì từ chối trước khi đọc thân, không lưu', async () => {
    expect(MAX_MODEL_BYTES).toBe(200 * 1024 * 1024);
    const caches = new MemCaches();
    const hub = fakeHub(tinyFiles, { lie: MAX_MODEL_BYTES + 1 });
    const r = await codeOf(downloadModelToCache({ ...base, caches, fetch: hub.fetch }));
    expect(r).toEqual({
      code: 'policy.load_failed',
      detail: { reason: 'too_large', bytes: MAX_MODEL_BYTES + 1, maxBytes: MAX_MODEL_BYTES },
    });
    expect(caches.store.has(policyCacheName(REPO, SHA_A))).toBe(false);
  });

  it('model trả về không có thân (không đếm được byte): từ chối, không đọc vào heap, không lưu', async () => {
    const caches = new MemCaches();
    const hub = fakeHub(tinyFiles);
    const fetch = (url: string, init?: { method?: string; body?: string }) =>
      url.endsWith(`/resolve/${SHA_A}/${MODEL_FILE}`)
        ? Promise.resolve(new Response(null))
        : hub.fetch(url, init);
    const r = await codeOf(downloadModelToCache({ ...base, caches, fetch }));
    expect(r).toEqual({ code: 'policy.load_failed', detail: { reason: 'empty_body' } });
    expect(caches.store.has(policyCacheName(REPO, SHA_A))).toBe(false);
  });

  it('so size với Hub (paths-info, POST): nhận đủ theo content-length nhưng lệch size của commit thì size_mismatch, không lưu', async () => {
    const caches = new MemCaches();
    const hub = fakeHub(tinyFiles, { size: tinyModel.byteLength + 10 });
    const r = await codeOf(downloadModelToCache({ ...base, caches, fetch: hub.fetch }));
    expect(r).toEqual({
      code: 'policy.load_failed',
      detail: {
        reason: 'size_mismatch',
        bytes: tinyModel.byteLength,
        size: tinyModel.byteLength + 10,
      },
    });
    expect(caches.store.has(policyCacheName(REPO, SHA_A))).toBe(false);
  });

  it('size của Hub vượt trần: từ chối trước khi tải model', async () => {
    const caches = new MemCaches();
    const hub = fakeHub(tinyFiles, { size: MAX_MODEL_BYTES + 1 });
    const r = await codeOf(downloadModelToCache({ ...base, caches, fetch: hub.fetch }));
    expect(r.detail).toMatchObject({ reason: 'too_large', bytes: MAX_MODEL_BYTES + 1 });
    expect(hub.calls.some((u) => u.endsWith(`/resolve/${SHA_A}/${MODEL_FILE}`))).toBe(false);
  });

  it('paths-info lỗi HTTP hoặc không có model ở commit: load_failed, không tải model', async () => {
    for (const [hub, want] of [
      [fakeHub(tinyFiles, { pathsInfoStatus: 503 }), { status: 503 }],
      [fakeHub({ [SPEC_FILE]: tinyFiles[SPEC_FILE]! }), { reason: 'no_size' }],
    ] as const) {
      const r = await codeOf(
        downloadModelToCache({ ...base, caches: new MemCaches(), fetch: hub.fetch }),
      );
      expect(r.code).toBe('policy.load_failed');
      expect(r.detail).toEqual(want);
      expect(hub.calls.some((u) => u.endsWith(`/resolve/${SHA_A}/${MODEL_FILE}`))).toBe(false);
    }
  });

  it('parsePathsInfo: đọc size và lfs.oid, sai dạng thì null', () => {
    const ok = [{ type: 'file', path: 'model.onnx', size: 5, lfs: { oid: 'a'.repeat(64) } }];
    expect(parsePathsInfo(ok, 'model.onnx')).toEqual({ size: 5, lfsOid: 'a'.repeat(64) });
    expect(parsePathsInfo([{ type: 'file', path: 'model.onnx', size: 5 }], 'model.onnx')).toEqual({
      size: 5,
      lfsOid: null,
    });
    for (const bad of [
      null,
      {},
      [{ type: 'directory', path: 'model.onnx', size: 5 }],
      [{ type: 'file', path: 'model.onnx', size: -1 }],
      [{ type: 'file', path: 'x', size: 5 }],
    ])
      expect(parsePathsInfo(bad, 'model.onnx')).toBeNull();
  });

  it('trần byte trong lúc tải: máy chủ báo độ dài nhỏ mà gửi nhiều hơn trần thì dừng, không lưu', async () => {
    const caches = new MemCaches();
    const hub = fakeHub(tinyFiles, { lie: 100 });
    const maxModelBytes = 2048;
    expect(tinyModel.byteLength).toBeGreaterThan(maxModelBytes);
    const r = await codeOf(
      downloadModelToCache({ ...base, caches, fetch: hub.fetch, maxModelBytes }),
    );
    expect(r.code).toBe('policy.load_failed');
    expect(r.detail).toMatchObject({ reason: 'too_large', maxBytes: maxModelBytes });
    expect(caches.store.has(policyCacheName(REPO, SHA_A))).toBe(false);
  });

  it('huỷ giữa chừng: policy.aborted, không lưu', async () => {
    const caches = new MemCaches();
    const ac = new AbortController();
    const e = await downloadModelToCache({
      ...base,
      caches,
      fetch: fakeHub(tinyFiles).fetch,
      signal: ac.signal,
      onProgress: (p) => {
        if (p.loaded > 0) ac.abort();
      },
    }).catch((x: unknown) => x);
    expect(e).toMatchObject({ code: 'policy.aborted' });
    expect(await caches.keys()).toEqual([]);
  });
});

describe('cachedModelSource (policy.worker)', () => {
  it('chưa có trong cache: load_failed not_cached, không tạo cache rỗng', async () => {
    const caches = new MemCaches();
    expect(await codeOf(cachedModelSource({ ...base, caches }).load())).toEqual({
      code: 'policy.load_failed',
      detail: { reason: 'not_cached' },
    });
    expect(await caches.keys()).toEqual([]);
  });

  it('cache dở (thiếu model) cũng là not_cached', async () => {
    const caches = new MemCaches();
    await downloadModelToCache({ ...base, caches, fetch: fakeHub(tinyFiles).fetch });
    const entries = caches.store.get(policyCacheName(REPO, SHA_A))!;
    entries.delete([...entries.keys()].find((k) => k.endsWith(MODEL_FILE))!);
    expect((await codeOf(cachedModelSource({ ...base, caches }).load())).detail).toEqual({
      reason: 'not_cached',
    });
  });

  it('main tải, worker mở: cùng model, chữ ký khớp input của ONNX', async () => {
    const caches = new MemCaches();
    await downloadModelToCache({ ...base, caches, fetch: fakeHub(tinyFiles).fetch });
    const src = cachedModelSource({ ...base, caches });
    const r = await src.load();
    expect(r.model).toEqual(tinyModel);
    const p = new OnnxPolicyRuntime(ortWebBackend(ort, { executionProviders: ['wasm'] }), src);
    const spec = await p.load();
    expect(expectedInputs(spec).sort()).toEqual(expectedInputs(tinySpec).sort());
    await p.dispose();
  });
});
