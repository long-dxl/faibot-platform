// SPDX-License-Identifier: Apache-2.0
// Cấu hình ESLint dùng chung: ranh giới gói và luật riêng của packages/contracts.
// Tách khỏi eslint.config.js để test gọi lại đúng các luật này.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { plugin } from './plugin.js';

/** File chạy trong control.worker của Studio (bản thật, bản giả, phần phục vụ RPC), tính từ `apps/studio`. */
export const CONTROL_WORKER_FILES = [
  'src/runtime/**/control.worker.ts',
  'src/runtime/control-host.ts',
];

/**
 * Chiều phụ thuộc được phép giữa các gói. Khoá và giá trị là thư mục gói.
 * Gói không có trong bảng thì không bị giới hạn. Sửa bảng này cần người duyệt kỹ thuật đồng ý.
 * Mục dạng `{ to, only }`: chỉ file khớp glob trong `only` (tính từ thư mục gói nguồn) được import.
 * @type {Record<string, import('./plugin.js').AllowEntry[]>}
 */
export const ALLOW = {
  'packages/contracts': [],
  'packages/ui-tokens': [],
  'packages/kinematics': ['packages/contracts'],
  'packages/transport': ['packages/contracts'],
  // sim chỉ dùng trong test (T1.2), khai là devDependency.
  'packages/feetech': [
    'packages/contracts',
    'packages/transport',
    { to: 'packages/sim', only: ['**/*.test.ts'] },
  ],
  'packages/sim': ['packages/contracts', 'packages/kinematics'],
  'packages/lerobot-compat': ['packages/contracts'],
  // Test HAL chạy trên bus ảo: sim và transport chỉ trong *.test.ts, khai là devDependency.
  'packages/hal': [
    'packages/contracts',
    'packages/feetech',
    'packages/lerobot-compat',
    'packages/kinematics',
    { to: 'packages/sim', only: ['**/*.test.ts'] },
    { to: 'packages/transport', only: ['**/*.test.ts'] },
  ],
  'packages/policy': ['packages/contracts'],
  // Test rollout qua bridge Python thật trên twin (WP-604): runtime chỉ trong test/, khai là devDependency.
  'packages/policy-remote': ['packages/contracts', { to: 'packages/runtime', only: ['test/**'] }],
  // runtime dựng transport từ yêu cầu kết nối; sim chỉ ở điểm ghép control.worker và trong test.
  'packages/runtime': [
    'packages/contracts',
    'packages/hal',
    // Cổng policy: control.worker chỉ nói với policy.worker qua `@faibotic/policy/link`, không
    // nạp ORT hay tải model. Test được dùng mọi điểm vào (policy giả).
    { to: 'packages/policy', only: ['src/worker/**'], subpaths: ['link'] },
    { to: 'packages/policy', only: ['**/*.test.ts'] },
    'packages/kinematics',
    'packages/transport',
    { to: 'packages/sim', only: ['src/worker/**', '**/*.test.ts'] },
    // Điểm ghép control.worker đọc/ghi file calibration theo LeRobot (CTO, PLAN 3.6 điểm 6); lõi runtime thì không.
    { to: 'packages/lerobot-compat', only: ['src/worker/**'] },
  ],
  'packages/hub': ['packages/contracts'],
  'packages/train': ['packages/contracts', 'packages/hub'],
  // Studio không gọi driver trực tiếp: không import feetech, transport.
  'apps/studio': [
    'packages/contracts',
    'packages/ui-tokens',
    'packages/kinematics',
    'packages/sim',
    'packages/lerobot-compat',
    'packages/hal',
    // Runtime chỉ chạy trong control.worker (PLAN 3.12 mục 4): đúng một file được nhập `@faibotic/runtime/worker`;
    // file khác cần kiểu của runtime thì nhập kiểu qua control.worker.ts.
    { to: 'packages/runtime', only: ['src/runtime/control.worker.ts'], subpaths: ['worker'] },
    // Cổng policy: main chỉ tải model vào Cache Storage (`hub-model`) và tạo policy.worker
    // (`policy.worker?worker`); control.worker chỉ dùng bộ chuyển `link`. ORT chỉ nằm trong policy.worker.
    {
      to: 'packages/policy',
      only: ['src/**'],
      except: [...CONTROL_WORKER_FILES, '**/*.test.ts', '**/*.test.tsx'],
      subpaths: ['hub-model', 'policy.worker?worker'],
    },
    {
      to: 'packages/policy',
      only: [...CONTROL_WORKER_FILES, 'src/runtime/policy-links.ts'],
      subpaths: ['link'],
    },
    { to: 'packages/policy', only: ['**/*.test.ts', '**/*.test.tsx', 'e2e/**'] },
    'packages/policy-remote',
    'packages/hub',
    'packages/train',
  ],
};

/**
 * Đọc tên gói từ package.json của mọi gói workspace.
 * @param {string} root thư mục gốc repo
 * @returns {Record<string, string>} tên gói → thư mục
 */
export function workspacePackages(root) {
  /** @type {Record<string, string>} */
  const out = {};
  for (const group of ['packages', 'apps', 'tools/spikes']) {
    const dir = join(root, group);
    if (!existsSync(dir)) continue;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const pkgJson = join(dir, entry.name, 'package.json');
      if (!entry.isDirectory() || !existsSync(pkgJson)) continue;
      /** @type {unknown} */
      const parsed = JSON.parse(readFileSync(pkgJson, 'utf8'));
      const { name } = /** @type {{ name: string }} */ (parsed);
      out[name] = `${group}/${entry.name}`;
    }
  }
  return out;
}

/** Cú pháp bị cấm trong packages/contracts: chỉ được có kiểu và hằng. */
export const CONTRACTS_RESTRICTED_SYNTAX = [
  {
    selector: 'FunctionDeclaration, FunctionExpression, ArrowFunctionExpression',
    message: 'contracts chỉ chứa kiểu và hằng: không có hàm có thân.',
  },
  {
    selector: 'ClassDeclaration, ClassExpression',
    message: 'contracts chỉ chứa kiểu và hằng: không có lớp.',
  },
  { selector: "VariableDeclaration[kind!='const']", message: 'contracts chỉ dùng const.' },
  { selector: 'TSEnumDeclaration', message: 'Dùng union hoặc object `as const`, không dùng enum.' },
  {
    selector: 'CallExpression, NewExpression, AwaitExpression, ImportExpression',
    message: 'Giá trị trong contracts phải là hằng, không gọi hàm.',
  },
  {
    selector:
      'Program > :not(ImportDeclaration, ExportNamedDeclaration, ExportAllDeclaration, TSInterfaceDeclaration, TSTypeAliasDeclaration, VariableDeclaration, EmptyStatement)',
    message: 'contracts chỉ chứa khai báo kiểu, hằng, import và export.',
  },
];

/**
 * Các khối cấu hình ESLint riêng của repo.
 * @param {string} root thư mục gốc repo
 * @returns {import('eslint').Linter.Config[]}
 */
export function faiboticConfigs(root) {
  return [
    {
      name: 'faibotic/boundaries',
      files: [
        'packages/**/*.{ts,tsx,js,mjs}',
        'apps/**/*.{ts,tsx,js,mjs}',
        'tools/spikes/**/*.{ts,tsx,js,mjs}',
      ],
      plugins: { faibotic: plugin },
      rules: {
        'faibotic/boundaries': ['error', { root, packages: workspacePackages(root), allow: ALLOW }],
      },
    },
    {
      name: 'faibotic/contracts',
      files: ['packages/contracts/src/**/*.ts'],
      ignores: ['**/*.test.ts', '**/*.test-d.ts'],
      plugins: { faibotic: plugin },
      rules: {
        'no-restricted-syntax': ['error', ...CONTRACTS_RESTRICTED_SYNTAX],
        'faibotic/require-doc-comment': 'error',
      },
    },
    {
      // Token và dữ liệu nhạy cảm không bao giờ vào bộ nhớ bền của trình duyệt từ thư viện.
      name: 'faibotic/no-web-storage-in-packages',
      files: ['packages/**/*.{ts,tsx}'],
      rules: {
        'no-restricted-globals': [
          'error',
          { name: 'localStorage', message: 'Không dùng localStorage trong thư viện.' },
          { name: 'sessionStorage', message: 'Không dùng sessionStorage trong thư viện.' },
        ],
      },
    },
  ];
}
