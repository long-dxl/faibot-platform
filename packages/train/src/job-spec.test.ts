// SPDX-License-Identifier: Apache-2.0
// C15: danh sách SHA-256 khớp kịch bản trong repo; lệnh khởi động kiểm SHA-256 thật bằng Python
// (volume đúng, volume bị sửa, không có volume thì tải file ghim revision).
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BOOTSTRAP_PY, checkScripts } from './job-spec.ts';
import { TRAIN_JOB_ENTRY, TRAIN_JOB_FILES } from './manifest.gen.ts';
import { SseParser, parseLogLine } from './logs.ts';

const root = join(import.meta.dirname, '..', '..', '..');
const python = process.env.COMPAT_PYTHON ?? 'python3';
const REV = '0123456789abcdef0123456789abcdef01234567';

describe('manifest.gen.ts', () => {
  it('khớp kịch bản hiện có (sửa kịch bản thì chạy node tools/train-job/manifest.mjs)', () => {
    const r = spawnSync(process.execPath, [join(root, 'tools/train-job/manifest.mjs'), '--check']);
    expect(r.stderr.toString()).toBe('');
    expect(r.status).toBe(0);
    expect(TRAIN_JOB_FILES).toHaveProperty([TRAIN_JOB_ENTRY]);
  });

  it('từ chối đường dẫn thoát khỏi thư mục kịch bản và SHA-256 sai dạng', () => {
    const base = { type: 'model' as const, repo: 'Faibotic/train-job', revision: REV };
    for (const p of ['../x.py', '/etc/passwd', 'a/../../b.py', 'a/./b.py']) {
      expect(() =>
        checkScripts({ ...base, files: { ...TRAIN_JOB_FILES, [p]: 'a'.repeat(64) } }),
      ).toThrow(/không an toàn/);
    }
    expect(() => checkScripts({ ...base, files: { [TRAIN_JOB_ENTRY]: 'xyz' } })).toThrow(/SHA-256/);
  });
});

describe('lệnh khởi động (Python thật)', () => {
  let dir: string;
  let server: Server;
  let port = 0;
  const served: string[] = [];

  function writeScripts(at: string, override?: string): void {
    for (const p of Object.keys(TRAIN_JOB_FILES)) {
      const dest = join(at, p);
      mkdirSync(dirname(dest), { recursive: true });
      writeFileSync(dest, readFileSync(join(root, p)));
    }
    // Kịch bản chính được thay bằng bản in ra để thấy đã được chạy; SHA-256 tính lại theo bản này.
    writeFileSync(join(at, TRAIN_JOB_ENTRY), override ?? 'print("ENTRY RAN")\n');
  }

  // Không dùng spawnSync: máy chủ HTTP giả chạy trong cùng tiến trình, phải để vòng sự kiện chạy.
  function run(env: Record<string, string>): Promise<{ code: number | null; out: string }> {
    return new Promise((resolve) => {
      const child = spawn(python, ['-c', BOOTSTRAP_PY], {
        env: { PATH: process.env.PATH ?? '', ...env },
      });
      let out = '';
      child.stdout.on('data', (b: Buffer) => (out += b.toString()));
      child.stderr.on('data', (b: Buffer) => (out += b.toString()));
      child.on('close', (code) => resolve({ code, out }));
    });
  }

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'faibotic-boot-'));
    writeScripts(join(dir, 'repo'));
    server = createServer((req, res) => {
      served.push(req.url ?? '');
      const m = /^\/([^/]+\/[^/]+)\/resolve\/([0-9a-f]{40})\/(.+)$/.exec(req.url ?? '');
      if (m === null || m[2] !== REV || req.headers.authorization !== undefined) {
        res.statusCode = 404;
        res.end();
        return;
      }
      try {
        res.end(readFileSync(join(dir, 'repo', m[3] ?? '')));
      } catch {
        res.statusCode = 404;
        res.end();
      }
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const a = server.address();
    port = typeof a === 'object' && a !== null ? a.port : 0;
  });

  afterAll(() => {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  });

  async function sha(text: string): Promise<string> {
    const { createHash } = await import('node:crypto');
    return createHash('sha256').update(text).digest('hex');
  }

  async function env(scriptsDir: string): Promise<Record<string, string>> {
    const files = { ...TRAIN_JOB_FILES, [TRAIN_JOB_ENTRY]: await sha('print("ENTRY RAN")\n') };
    return {
      FAIBOTIC_SCRIPTS_SHA256: JSON.stringify(files),
      FAIBOTIC_SCRIPTS_DIR: scriptsDir,
      FAIBOTIC_SCRIPTS_REPO: 'Faibotic/train-job',
      FAIBOTIC_SCRIPTS_REPO_TYPE: 'model',
      FAIBOTIC_SCRIPTS_REVISION: REV,
      FAIBOTIC_ENTRY: TRAIN_JOB_ENTRY,
      FAIBOTIC_HUB_URL: `http://127.0.0.1:${port}`,
    };
  }

  it('volume đúng: chạy kịch bản chính', async () => {
    const r = await run(await env(join(dir, 'repo')));
    expect(r.out).toContain('FAIBOTIC scripts ok source=volume');
    expect(r.out).toContain('ENTRY RAN');
    expect(r.code).toBe(0);
  });

  it('một file bị sửa: dừng mã 3 với train.scripts_mismatch, không chạy kịch bản', async () => {
    const bad = join(dir, 'bad');
    writeScripts(bad, 'print("ENTRY RAN")\nprint("đã bị sửa")\n');
    const r = await run(await env(bad));
    expect(r.code).toBe(3);
    expect(r.out).toContain(`FAIBOTIC_ERROR train.scripts_mismatch ${TRAIN_JOB_ENTRY}`);
    expect(r.out).not.toContain('ENTRY RAN');
  });

  it('không có volume: tải file ghim revision (không gửi token) rồi kiểm như trên', async () => {
    const r = await run({
      ...(await env(join(dir, 'không-có'))),
      HF_TOKEN: 'hf_secretCCCCCCCCCCCCCCCCCCCC',
    });
    expect(r.out).toContain('volume missing, download pinned revision');
    expect(r.out).toContain('FAIBOTIC scripts ok source=download');
    expect(r.out).toContain('ENTRY RAN');
    expect(r.code).toBe(0);
    expect(served.every((u) => u.startsWith(`/Faibotic/train-job/resolve/${REV}/`))).toBe(true);
  });
});

describe('log', () => {
  it('SSE tách đúng khi khối bị cắt giữa chừng; bỏ keep-alive', () => {
    const p = new SseParser();
    const ev = `data: ${JSON.stringify({ data: 'xin chào', timestamp: 't1' })}\n\n`;
    expect(p.push(': keep-alive\n\n' + ev.slice(0, 10))).toEqual([]);
    expect(p.push(ev.slice(10) + 'data: thô\r\n\r\n')).toEqual([
      { data: 'xin chào', timestamp: 't1' },
      { data: 'thô', timestamp: null },
    ]);
  });

  it('đọc bước và loss của lerobot-train, kể cả hậu tố K', () => {
    expect(
      parseLogLine('step:2K smpl:16K ep:31 epch:1.04 loss:0.087 grdn:9.1', null),
    ).toMatchObject({
      step: 2000,
      loss: 0.087,
    });
    expect(parseLogLine('FAIBOTIC_ERROR train.không_có x', null).error).toBeUndefined();
    expect(parseLogLine('token hf_abcdefghijklmnop', null).text).toBe('token hf_***');
  });
});
