// SPDX-License-Identifier: Apache-2.0
// Mọi file nguồn (được theo dõi hoặc mới, không bị gitignore) phải có dòng SPDX trong 3 dòng đầu.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const SOURCE = /\.(ts|tsx|js|mjs|cjs|sh|py)$/;
const TAG = 'SPDX-License-Identifier: Apache-2.0';

const files = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard'], {
  encoding: 'utf8',
})
  .split('\n')
  .filter((f) => SOURCE.test(f));

const missing = files.filter((f) => {
  let head;
  try {
    head = readFileSync(f, 'utf8').split('\n', 3).join('\n');
  } catch {
    return false; // file đã xoá nhưng chưa commit
  }
  return !head.includes(TAG);
});

if (missing.length > 0) {
  console.error(`check-spdx: thiếu "${TAG}" trong 3 dòng đầu:`);
  for (const f of missing) console.error(`  ${f}`);
  process.exit(1);
}
console.log(`check-spdx ok (${files.length} file nguồn)`);
