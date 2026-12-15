// SPDX-License-Identifier: Apache-2.0
// T5.5 (ADR 0013 mục 5): màn Chạy hiện EP của policy trong trình duyệt và vì sao rơi về CPU.
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { PolicyEp } from './PolicyEp.tsx';

const base = { p95Ms: 731.6, warmupMs: 900, runs: 20, thresholdMs: 800 };

describe('PolicyEp', () => {
  it('wasm: nhãn "Chạy bằng CPU (wasm)", số đo, ngưỡng và lý do', () => {
    const html = renderToStaticMarkup(
      <PolicyEp
        selfTest={{ ...base, executionProvider: 'wasm', fallbackReason: 'software_adapter' }}
      />,
    );
    expect(html).toContain('data-ep="wasm"');
    expect(html).toContain('Chạy bằng CPU (wasm)');
    expect(html).toContain('732 ms');
    expect(html).toContain('ngưỡng 800 ms');
    expect(html).toContain('bộ dựng hình phần mềm');
  });

  it('WebGPU: nhãn GPU, không có câu rơi về CPU', () => {
    const html = renderToStaticMarkup(
      <PolicyEp selfTest={{ ...base, p95Ms: 41, executionProvider: 'webgpu' }} />,
    );
    expect(html).toContain('data-ep="webgpu"');
    expect(html).toContain('Chạy bằng GPU (WebGPU)');
    expect(html).not.toContain('CPU');
  });

  it('p95 lúc nạp từ 90% ngưỡng trở lên: cảnh báo nhẹ sát ngưỡng; dưới 90% không cảnh báo', () => {
    const near = { ...base, thresholdMs: 1466, executionProvider: 'wasm' as const };
    const at = renderToStaticMarkup(<PolicyEp selfTest={{ ...near, p95Ms: 0.9 * 1466 }} />);
    expect(at).toContain('data-testid="run-policy-near-limit"');
    expect(at).toContain('sát ngưỡng');
    expect(at).toContain('policy-bridge');
    const over = renderToStaticMarkup(<PolicyEp selfTest={{ ...near, p95Ms: 1400 }} />);
    expect(over).toContain('run-policy-near-limit');
    const below = renderToStaticMarkup(<PolicyEp selfTest={{ ...near, p95Ms: 1300 }} />);
    expect(below).not.toContain('run-policy-near-limit');
    expect(renderToStaticMarkup(<PolicyEp selfTest={{ ...near, p95Ms: 854 }} />)).not.toContain(
      'run-policy-near-limit',
    );
  });

  it('nêu hạn mỗi lần suy luận khi chạy nếu policy báo', () => {
    const html = renderToStaticMarkup(
      <PolicyEp selfTest={{ ...base, executionProvider: 'wasm', inferTimeoutMs: 1666 }} />,
    );
    expect(html).toContain('tối đa 1666 ms');
  });

  it('không báo EP (bridge, policy giả) hoặc chưa tự đo: không hiện gì', () => {
    expect(renderToStaticMarkup(<PolicyEp selfTest={base} />)).toBe('');
    expect(renderToStaticMarkup(<PolicyEp selfTest={undefined} />)).toBe('');
  });
});
