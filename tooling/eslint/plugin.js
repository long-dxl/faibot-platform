// SPDX-License-Identifier: Apache-2.0
// Luật ESLint riêng của repo: ranh giới phụ thuộc giữa các gói và chú thích bắt buộc trong contracts.
import { dirname, relative, resolve, sep } from 'node:path';

/**
 * Tìm gói workspace chứa một đường dẫn tương đối so với gốc repo.
 * @param {string} rel đường dẫn dùng dấu `/`
 * @returns {string | null} ví dụ `packages/feetech`
 */
export function workspaceDirOf(rel) {
  const m = /^(packages\/[^/]+|apps\/[^/]+|tools\/spikes\/[^/]+)(\/|$)/.exec(rel);
  return m?.[1] ?? null;
}

/** @param {string} p */
const toPosix = (p) => p.split(sep).join('/');

/**
 * Đổi glob đơn giản (`**`, `*`, `?`) thành RegExp khớp cả chuỗi.
 * @param {string} glob
 * @returns {RegExp}
 */
export function globToRegExp(glob) {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob.charAt(i);
    if (c === '*' && glob[i + 1] === '*') {
      i++;
      if (glob[i + 1] === '/') {
        i++;
        re += '(?:.*/)?';
      } else {
        re += '.*';
      }
    } else if (c === '*') re += '[^/]*';
    else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`);
}

/**
 * Một quyền import: cả gói đích, hoặc dạng đối tượng với các bộ lọc (glob tính từ thư mục gói nguồn):
 * - `only`: chỉ file khớp một glob được import (không ghi thì mọi file);
 * - `except`: file khớp một glob thì không được, kể cả khi khớp `only`;
 * - `subpaths`: chỉ các điểm vào này của gói đích (`.` là điểm vào chính, `hub-model` cho `<gói>/hub-model`);
 *   mục có `?` (ví dụ `policy.worker?worker`) phải khớp cả hậu tố. Không ghi thì mọi điểm vào.
 * Nhiều mục cùng `to` thì chỉ cần một mục khớp.
 * @typedef {string | { to: string; only?: string[]; except?: string[]; subpaths?: string[] }} AllowEntry
 */

/**
 * Gói `from` có được import gói `to` từ file `fileInPkg` (đường dẫn tính từ thư mục gói) không.
 * @param {AllowEntry[] | undefined} entries
 * @param {string} from
 * @param {string} to
 * @param {string} fileInPkg
 * @param {string | null} [subpath] điểm vào được import kèm hậu tố `?…` (`.` là điểm vào chính);
 *   `null` khi không biết (import tương đối), khi đó mục có `subpaths` không khớp.
 * @returns {boolean}
 */
export function importAllowed(entries, from, to, fileInPkg, subpath = '.') {
  if (to === from || entries === undefined) return true;
  const base = subpath === null ? null : (subpath.split('?')[0] ?? subpath);
  return entries.some((e) => {
    if (typeof e === 'string') return e === '*' || e === to;
    if (e.to !== to) return false;
    if (e.only !== undefined && !e.only.some((g) => globToRegExp(g).test(fileInPkg))) return false;
    if (e.except?.some((g) => globToRegExp(g).test(fileInPkg))) return false;
    if (e.subpaths === undefined) return true;
    return e.subpaths.some((p) => (p.includes('?') ? p === subpath : p === base));
  });
}

/** Điểm vào phụ được phép theo gói (ngoài `<gói>/testing`). */
const DEEP_ENTRIES = /** @type {Record<string, string[]>} */ ({
  '@faibotic/lerobot-compat': ['dataset-v3', 'recorder'],
  // Cổng policy: main tải model vào cache, control.worker nói với policy.worker qua cổng.
  '@faibotic/policy': ['hub-model', 'link', 'policy.worker'],
  // Runtime trong control.worker (PLAN 3.5 điểm 4, 3.12 mục 4); ALLOW chỉ cho control.worker.ts của Studio.
  '@faibotic/runtime': ['worker'],
});

/** @type {import('eslint').Rule.RuleModule} */
const boundaries = {
  meta: {
    type: 'problem',
    docs: { description: 'Chặn import ngược chiều giữa các gói' },
    schema: [
      {
        type: 'object',
        properties: {
          root: { type: 'string' },
          packages: { type: 'object', additionalProperties: { type: 'string' } },
          allow: {
            type: 'object',
            additionalProperties: {
              type: 'array',
              items: {
                anyOf: [
                  { type: 'string' },
                  {
                    type: 'object',
                    properties: {
                      to: { type: 'string' },
                      only: { type: 'array', items: { type: 'string' }, minItems: 1 },
                      except: { type: 'array', items: { type: 'string' }, minItems: 1 },
                      subpaths: { type: 'array', items: { type: 'string' }, minItems: 1 },
                    },
                    required: ['to'],
                    additionalProperties: false,
                  },
                ],
              },
            },
          },
        },
        required: ['root', 'packages', 'allow'],
        additionalProperties: false,
      },
    ],
    messages: {
      forbidden: 'Gói {{from}} không được import {{to}} (ranh giới phụ thuộc).',
      forbiddenSubpath:
        'File này của {{from}} không được import "{{spec}}" (ranh giới phụ thuộc theo điểm vào).',
      deep: 'Chỉ import {{name}} qua điểm vào chính, không import đường dẫn con "{{spec}}".',
      relative: 'Import tương đối sang gói khác ({{to}}); dùng tên gói {{name}}.',
    },
  },
  create(context) {
    /** @type {unknown} */
    const raw = context.options[0];
    const opts =
      /** @type {{ root: string; packages: Record<string, string>; allow: Record<string, AllowEntry[]> }} */ (
        raw
      );
    const fileRel = toPosix(relative(opts.root, context.filename));
    const from = workspaceDirOf(fileRel);
    if (from === null) return {};
    const dirToName = Object.fromEntries(Object.entries(opts.packages).map(([n, d]) => [d, n]));
    const allowed = opts.allow[from];

    const fileInPkg = fileRel.slice(from.length + 1);
    /** @param {string} to @param {string | null} subpath */
    const isAllowed = (to, subpath) => importAllowed(allowed, from, to, fileInPkg, subpath);

    /** @param {import('eslint').Rule.Node} node @param {unknown} source */
    function check(node, source) {
      if (typeof source !== 'string') return;
      if (source.startsWith('@faibotic/')) {
        const parts = source.split('/');
        const name = `${parts[0]}/${parts[1]}`;
        const to = opts.packages[name];
        if (to === undefined) return;
        // Ngoại lệ duy nhất: `<gói>/testing` (bản giả cho test, ví dụ Hub giả) trong file test,
        // trong thư mục `testing/` hoặc `e2e/`; mã chạy thật vẫn chỉ qua điểm vào chính.
        const testingOk =
          parts.length === 3 &&
          parts[2] === 'testing' &&
          /(^|\/)(e2e|testing)\/|\.test\.tsx?$/.test(fileRel);
        // Điểm vào phụ đã khai trong `exports` (PLAN 3.4): writer v3 và recorder của lerobot-compat, chỉ nạp
        // trong recorder.worker và công cụ đo.
        // Hậu tố của Vite (`?worker`, `?url`) không phải một phần của tên điểm vào.
        const sub = parts.length > 2 ? parts.slice(2).join('/') : '.';
        const subBase = sub.split('?')[0] ?? sub;
        const subpathOk = parts.length === 3 && (DEEP_ENTRIES[name] ?? []).includes(subBase);
        if (parts.length > 2 && !testingOk && !subpathOk) {
          context.report({ node, messageId: 'deep', data: { name, spec: source } });
        }
        if (!isAllowed(to, sub)) {
          context.report({
            node,
            messageId: sub === '.' ? 'forbidden' : 'forbiddenSubpath',
            data: { from, to, spec: source },
          });
        }
        return;
      }
      if (source.startsWith('.')) {
        const target = toPosix(relative(opts.root, resolve(dirname(context.filename), source)));
        const to = workspaceDirOf(target);
        if (to === null || to === from) return;
        context.report({
          node,
          messageId: 'relative',
          data: { to, name: dirToName[to] ?? to },
        });
        if (!isAllowed(to, null))
          context.report({ node, messageId: 'forbidden', data: { from, to } });
      }
    }

    return {
      ImportDeclaration: (node) => check(node, node.source.value),
      ExportNamedDeclaration: (node) => check(node, node.source?.value),
      ExportAllDeclaration: (node) => check(node, node.source.value),
      ImportExpression: (node) => {
        if (node.source.type === 'Literal') check(node, node.source.value);
      },
    };
  },
};

/** @type {import('eslint').Rule.RuleModule} */
const requireDocComment = {
  meta: {
    type: 'suggestion',
    docs: {
      description: 'Mỗi kiểu, interface và hằng được export phải có chú thích ngay phía trên',
    },
    schema: [],
    messages: { missing: 'Thiếu chú thích một dòng cho "{{name}}".' },
  },
  create(context) {
    const source = context.sourceCode;
    return {
      /** @param {import('eslint').Rule.Node} node */
      'Program > ExportNamedDeclaration[declaration]'(node) {
        if (node.type !== 'ExportNamedDeclaration' || !node.declaration) return;
        if (source.getCommentsBefore(node).length > 0) return;
        const decl = node.declaration;
        // Khai báo TS (interface, type) không có trong kiểu ESTree nhưng có `id` lúc chạy.
        const name =
          decl.type === 'VariableDeclaration'
            ? decl.declarations
                .map((d) => (d.id.type === 'Identifier' ? d.id.name : '?'))
                .join(', ')
            : (decl.id?.name ?? '?');
        context.report({ node, messageId: 'missing', data: { name } });
      },
    };
  },
};

export const plugin = {
  meta: { name: 'faibotic', version: '0.0.0' },
  rules: { boundaries, 'require-doc-comment': requireDocComment },
};
