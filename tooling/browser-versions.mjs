// SPDX-License-Identifier: Apache-2.0
// Ma trận trình duyệt cho e2e: Chrome và Edge bản stable cộng 2 bản chính trước đó.
// - Chrome: Chrome for Testing (bản stable hiện hành từ last-known-good-versions.json; mỗi bản chính lấy
//   bản mới nhất từ latest-versions-per-milestone-with-downloads.json, gói linux64).
// - Edge: kho apt packages.microsoft.com/repos/edge (file Packages có SHA-256), mỗi bản chính lấy bản mới nhất.
// Dùng: node tooling/browser-versions.mjs [--count 3]   → JSON cho `strategy.matrix.include` của GitHub Actions.
import { fileURLToPath } from 'node:url';

export const CFT_BASE = 'https://googlechromelabs.github.io/chrome-for-testing';
export const EDGE_REPO = 'https://packages.microsoft.com/repos/edge';

/**
 * @typedef {{ browser: 'chrome' | 'msedge'; major: number; version: string; url: string; sha256: string }} MatrixEntry
 */

/**
 * So hai chuỗi phiên bản dạng a.b.c.d (phần sau `-` bỏ qua).
 * @param {string} a
 * @param {string} b
 * @returns {number}
 */
export function compareVersions(a, b) {
  const pa = (a.split('-')[0] ?? '').split('.').map(Number);
  const pb = (b.split('-')[0] ?? '').split('.').map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

/**
 * Chrome stable và `count - 1` bản chính trước đó.
 * @param {unknown} lastKnownGood nội dung last-known-good-versions.json
 * @param {unknown} perMilestone nội dung latest-versions-per-milestone-with-downloads.json
 * @param {number} count
 * @returns {MatrixEntry[]}
 */
export function pickChrome(lastKnownGood, perMilestone, count = 3) {
  const lkg = /** @type {{ channels?: { Stable?: { version?: string } } }} */ (lastKnownGood);
  const stable = lkg.channels?.Stable?.version;
  if (typeof stable !== 'string') throw new Error('Chrome for Testing: không thấy bản Stable');
  const major = Number(stable.split('.')[0]);
  const ms =
    /** @type {{ milestones?: Record<string, { version: string; downloads?: { chrome?: { platform: string; url: string }[] } }> }} */ (
      perMilestone
    ).milestones ?? {};
  /** @type {MatrixEntry[]} */
  const out = [];
  for (let m = major; m > major - count; m--) {
    const entry = ms[String(m)];
    const url = entry?.downloads?.chrome?.find((d) => d.platform === 'linux64')?.url;
    if (!entry || !url) throw new Error(`Chrome for Testing: thiếu bản ${m} cho linux64`);
    // Mỗi bản chính lấy bản mới nhất của nhánh đó (với bản stable hiện hành là bản vá mới nhất của nhánh stable).
    out.push({ browser: 'chrome', major: m, version: entry.version, url, sha256: '' });
  }
  return out;
}

/**
 * Tách file Packages của kho apt thành các khối trường.
 * @param {string} text
 * @returns {Record<string, string>[]}
 */
export function parsePackages(text) {
  return text
    .split(/\n\s*\n/)
    .map((block) => {
      /** @type {Record<string, string>} */
      const f = {};
      for (const line of block.split('\n')) {
        const m = /^([A-Za-z0-9-]+):\s*(.*)$/.exec(line);
        if (m && m[1] !== undefined && m[2] !== undefined) f[m[1]] = m[2];
      }
      return f;
    })
    .filter((f) => f['Package'] !== undefined);
}

/**
 * Edge stable (bản chính cao nhất trong kho) và `count - 1` bản chính trước đó; mỗi bản chính lấy bản mới nhất.
 * @param {string} packagesText nội dung dists/stable/main/binary-amd64/Packages
 * @param {number} count
 * @returns {MatrixEntry[]}
 */
export function pickEdge(packagesText, count = 3) {
  /** @type {Map<number, Record<string, string>>} */
  const best = new Map();
  for (const p of parsePackages(packagesText)) {
    if (p['Package'] !== 'microsoft-edge-stable' || p['Architecture'] !== 'amd64') continue;
    const v = p['Version'];
    if (!v || !p['Filename'] || !/^[0-9a-f]{64}$/.test(p['SHA256'] ?? '')) continue;
    const major = Number(v.split('.')[0]);
    const cur = best.get(major);
    if (!cur || compareVersions(v, cur['Version'] ?? '0') > 0) best.set(major, p);
  }
  const majors = [...best.keys()].sort((a, b) => b - a);
  const top = majors[0];
  if (top === undefined) throw new Error('Edge: kho không có microsoft-edge-stable');
  /** @type {MatrixEntry[]} */
  const out = [];
  for (let m = top; m > top - count; m--) {
    const p = best.get(m);
    if (!p) throw new Error(`Edge: kho thiếu bản ${m}`);
    out.push({
      browser: 'msedge',
      major: m,
      version: (p['Version'] ?? '').replace(/-\d+$/, ''),
      url: `${EDGE_REPO}/${p['Filename'] ?? ''}`,
      sha256: p['SHA256'] ?? '',
    });
  }
  return out;
}

/** @param {string} url */
async function get(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return res;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const i = process.argv.indexOf('--count');
  const count = i >= 0 ? Number(process.argv[i + 1]) : 3;
  const [lkg, pm, pk] = await Promise.all([
    get(`${CFT_BASE}/last-known-good-versions.json`).then((r) => r.json()),
    get(`${CFT_BASE}/latest-versions-per-milestone-with-downloads.json`).then((r) => r.json()),
    get(`${EDGE_REPO}/dists/stable/main/binary-amd64/Packages`).then((r) => r.text()),
  ]);
  const matrix = [...pickChrome(lkg, pm, count), ...pickEdge(pk, count)];
  process.stdout.write(`${JSON.stringify(matrix)}\n`);
}
