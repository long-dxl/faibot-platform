// SPDX-License-Identifier: Apache-2.0
// Sinh `packages/train/src/manifest.gen.ts`: danh sách file kịch bản job kèm SHA-256 (C15).
// Studio gửi danh sách này vào job; job kiểm từng file trước khi chạy. Sửa kịch bản thì chạy lại:
//   node tools/train-job/manifest.mjs           # ghi file
//   node tools/train-job/manifest.mjs --check   # chỉ so, lệch thì thoát mã 1
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

const root = join(import.meta.dirname, '..', '..');
export const ENTRY = 'tools/train-job/job/train_job.py';
const OUT = join(root, 'packages/train/src/manifest.gen.ts');

/** File Python của kịch bản job, và của công cụ xuất ONNX khi đã có (chỉ cấp trên cùng, không gồm `tiny/`). */
function collect() {
  /** @type {string[]} */
  const files = [];
  const walk = (/** @type {string} */ dir) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (e.isDirectory() && e.name !== '__pycache__') walk(p);
      else if (e.isFile() && e.name.endsWith('.py'))
        files.push(relative(root, p).split(sep).join('/'));
    }
  };
  walk(join(root, 'tools/train-job/job'));
  const onnx = join(root, 'tools/export-onnx');
  if (existsSync(onnx)) {
    for (const e of readdirSync(onnx, { withFileTypes: true })) {
      if (e.isFile() && e.name.endsWith('.py')) files.push(`tools/export-onnx/${e.name}`);
    }
  }
  return files.sort();
}

export function render() {
  const lines = collect().map((p) => {
    const h = createHash('sha256')
      .update(readFileSync(join(root, p)))
      .digest('hex');
    // Cùng cách xuống dòng với prettier (printWidth 100) để `pnpm lint` không đổi file sinh ra.
    const one = `  '${p}': '${h}',`;
    return one.length <= 100 ? one : `  '${p}':\n    '${h}',`;
  });
  return [
    '// SPDX-License-Identifier: Apache-2.0',
    '// Sinh bởi tools/train-job/manifest.mjs; không sửa tay. Kịch bản job (C15) và SHA-256 của từng file.',
    '',
    '/** Kịch bản chính, đường dẫn trong repo kịch bản. */',
    `export const TRAIN_JOB_ENTRY = '${ENTRY}';`,
    '',
    '/** Đường dẫn trong repo kịch bản → SHA-256 (hex). */',
    'export const TRAIN_JOB_FILES: Readonly<Record<string, string>> = {',
    ...lines,
    '};',
    '',
  ].join('\n');
}

if (process.argv[1] === import.meta.filename) {
  const text = render();
  if (process.argv.includes('--check')) {
    const cur = existsSync(OUT) ? readFileSync(OUT, 'utf8') : '';
    if (cur !== text) {
      console.error('manifest.gen.ts lệch kịch bản; chạy: node tools/train-job/manifest.mjs');
      process.exit(1);
    }
  } else {
    writeFileSync(OUT, text);
    console.log(`đã ghi ${relative(root, OUT)}`);
  }
}
