// SPDX-License-Identifier: Apache-2.0
// WP-011 (chuẩn bị, không tạo job): kiểm kịch bản thử chạy đúng tại máy trước khi xin duyệt.
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  buildProbeJob,
  PROBE_PORT_AUTH,
  PROBE_PORT_PUBLIC,
  PROBE_TIMEOUT_SECONDS,
  probeShellScript,
  probeWsUrl,
} from './job-spec.ts';

const here = import.meta.dirname;
const python = process.env.PROBE_PYTHON ?? 'python3';
const hasPython = spawnSync(python, ['--version']).status === 0;
const writeFileSource = readFileSync(join(here, 'write_file.py'), 'utf8');
const fakeToken = ['hf', 'x'.repeat(10)].join('_'); // không giống token thật
const nonce = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';

describe('job-spec', () => {
  const spec = buildProbeJob({
    repo: 'someone/faibotic-probe',
    repoType: 'dataset',
    repoPrivate: true,
    scriptRevision: 'abc123',
    token: fakeToken,
    writeFileSource,
    nonce,
  });

  it('cpu-basic, có timeout; một cổng cần token và một cổng công khai (tập con của ports)', () => {
    expect(spec.flavor).toBe('cpu-basic');
    expect(spec.timeoutSeconds).toBe(PROBE_TIMEOUT_SECONDS);
    expect(spec.timeoutSeconds).toBeLessThanOrEqual(600);
    expect(spec.expose).toEqual({ ports: [8000, 8001], portsPublic: [8001] });
    expect(spec.expose.portsPublic.every((p) => spec.expose.ports.includes(p))).toBe(true);
    expect(probeWsUrl('job1', PROBE_PORT_PUBLIC, nonce)).toBe(
      `wss://job1--8001.hf.jobs/ws/${nonce}`,
    );
    expect(PROBE_PORT_AUTH).toBe(8000);
  });

  it('đường c: mount repo thử chỉ-đọc, ghim cùng revision với đường b', () => {
    expect(spec.volumes).toEqual([
      {
        type: 'dataset',
        source: 'someone/faibotic-probe',
        mountPath: '/mnt/probe',
        revision: 'abc123',
        readOnly: true,
      },
    ]);
  });

  it('nonce phải ngẫu nhiên đủ dài', () => {
    expect(() =>
      buildProbeJob({
        repo: 'a/b',
        repoType: 'dataset',
        repoPrivate: true,
        scriptRevision: 'r',
        token: fakeToken,
        writeFileSource,
        nonce: 'abc',
      }),
    ).toThrow();
  });

  it('token chỉ nằm trong secrets', () => {
    const { secrets, ...rest } = spec;
    expect(secrets.HF_TOKEN).toBe(fakeToken);
    expect(JSON.stringify(rest)).not.toContain(fakeToken);
  });

  it('token không có trong command, environment, labels', () => {
    expect(spec.command.join('\n')).not.toContain(fakeToken);
    expect(Object.values(spec.environment).join('\n')).not.toContain(fakeToken);
    expect(Object.keys(spec.environment)).not.toContain('HF_TOKEN');
    expect(Object.values(spec.labels).join('\n')).not.toContain(fakeToken);
  });

  it('đường b chỉ gắn token khi repo riêng tư', () => {
    expect(spec.environment.PROBE_REPO_PRIVATE).toBe('1');
    const pub = buildProbeJob({
      repo: 'someone/faibotic-probe',
      repoType: 'dataset',
      repoPrivate: false,
      scriptRevision: 'abc123',
      token: fakeToken,
      writeFileSource,
      nonce,
    });
    expect(pub.environment.PROBE_REPO_PRIVATE).toBe('0');
    expect(probeShellScript(writeFileSource)).toContain('if private else {}');
  });

  it('kịch bản tải về ghim theo revision; độ dài lệnh inline được ghi lại', () => {
    expect(spec.environment.PROBE_SCRIPT_URL).toBe(
      'https://huggingface.co/datasets/someone/faibotic-probe/resolve/abc123/probe/echo_ws.py',
    );
    const len = Buffer.byteLength(spec.command.join(' '));
    console.log(`độ dài lệnh inline: ${len} byte`);
    expect(len).toBeLessThan(8_000);
  });

  it('kịch bản shell cú pháp hợp lệ', () => {
    expect(spawnSync('sh', ['-n', '-c', probeShellScript(writeFileSource)]).status).toBe(0);
  });
});

describe.skipIf(!hasPython)('echo_ws.py tại máy', () => {
  let proc: ChildProcess;
  const port = 47000 + Math.floor(Math.random() * 1000);

  beforeAll(async () => {
    proc = spawn(python, [join(here, 'echo_ws.py'), String(port)], {
      env: {
        ...process.env,
        PROBE_MAX_SECONDS: '30',
        PROBE_WS_PATH: `/ws/${nonce}`,
        PROBE_HELLO: `hello-${nonce}`,
      },
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    await new Promise<void>((resolve) => {
      proc.stdout?.on('data', (b: Buffer) => {
        if (b.toString().includes('listening')) resolve();
      });
    });
  });
  afterAll(() => {
    proc.kill();
  });

  it('GET /health trả 200', async () => {
    const r = await fetch(`http://127.0.0.1:${port}/health`);
    expect(r.status).toBe(200);
  });

  async function open(path: string): Promise<WebSocket> {
    const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`);
    await new Promise((resolve, reject) => {
      ws.onopen = resolve;
      ws.onerror = reject;
    });
    return ws;
  }
  const next = (ws: WebSocket): Promise<string> =>
    new Promise((resolve) => {
      ws.onmessage = (e: MessageEvent) => resolve(String(e.data));
    });

  it('sai đường dẫn ngẫu nhiên: máy chủ trả 404, WebSocket không mở', async () => {
    await expect(open('/ws/doan-mo')).rejects.toBeDefined();
  });

  it('thông điệp đầu sai thì bị đóng 1008', async () => {
    const ws = await open(`/ws/${nonce}`);
    const closed = new Promise<number>((resolve) => {
      ws.onclose = (e: CloseEvent) => resolve(e.code);
    });
    ws.send('hello-sai');
    expect(await closed).toBe(1008);
  });

  it('WebSocket: chào đúng, rồi 100 thông điệp gửi và nhận đúng thứ tự', async () => {
    const ws = await open(`/ws/${nonce}`);
    const ready = next(ws);
    ws.send(`hello-${nonce}`);
    expect(await ready).toBe('ready');
    const got: string[] = [];
    const rtts: number[] = [];
    for (let i = 0; i < 100; i++) {
      const t = performance.now();
      const reply = next(ws);
      ws.send(`m${i}`);
      got.push(await reply);
      rtts.push(performance.now() - t);
    }
    ws.close();
    expect(got).toEqual(Array.from({ length: 100 }, (_, i) => `m${i}`));
    rtts.sort((a, b) => a - b);
    console.log(`echo tại máy: p50 ${rtts[50]?.toFixed(2)} ms, p95 ${rtts[95]?.toFixed(2)} ms`);
  });
});

describe.skipIf(!hasPython)('write_file.py với Hub giả', () => {
  it('commit đúng định dạng, gửi token trong header, không in token', async () => {
    let seen: { url?: string | undefined; auth?: string | undefined; body?: string } = {};
    const server = createServer((req: IncomingMessage, res) => {
      let body = '';
      req.on('data', (c: Buffer) => (body += c.toString()));
      req.on('end', () => {
        seen = { url: req.url, auth: req.headers.authorization, body };
        res.writeHead(200, { 'content-type': 'application/json' }).end('{}');
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const { port } = server.address() as AddressInfo;
    const out = await new Promise<{ code: number | null; stdout: string }>((resolve) => {
      const p = spawn(python, [join(here, 'write_file.py')], {
        env: {
          ...process.env,
          HF_TOKEN: fakeToken,
          PROBE_REPO: 'someone/faibotic-probe',
          HF_ENDPOINT: `http://127.0.0.1:${port}`,
        },
      });
      let stdout = '';
      p.stdout.on('data', (b: Buffer) => (stdout += b.toString()));
      p.on('close', (code) => resolve({ code, stdout }));
    });
    server.close();
    expect(out.code).toBe(0);
    expect(out.stdout).toContain('has_token=yes');
    expect(out.stdout).toContain('result=ok http=200');
    expect(out.stdout).not.toContain(fakeToken);
    expect(seen.url).toBe('/api/datasets/someone/faibotic-probe/commit/main');
    expect(seen.auth).toBe(`Bearer ${fakeToken}`);
    const lines = (seen.body ?? '').split('\n').map((l) => JSON.parse(l) as { key: string });
    expect(lines.map((l) => l.key)).toEqual(['header', 'file']);
  }, 30_000);
});
