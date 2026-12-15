// SPDX-License-Identifier: Apache-2.0
// Đóng gói một bản phát hành Studio bất biến từ bản build.
//
//   node tooling/release-pack.mjs pack --tag vX.Y.Z --commit <sha> --sbom sbom.cdx.json \
//        --notice-deps notice-deps.txt [--dist apps/studio/dist] [--out dist/release] [--tarball]
//   node tooling/release-pack.mjs verify <thư mục gói>
//   node tooling/release-pack.mjs check-tag vX.Y.Z
//
// Gói `faibotic-studio-X.Y.Z/` gồm: site/ (bản build tĩnh + release.json), host/ (header bảo mật cho
// Cloudflare Pages/Netlify và Vercel), LICENSE, NOTICE (của repo nối danh sách dependency), sbom.cdx.json,
// SHA256SUMS (định dạng `sha256sum -c`). Thư mục gói đã có thì dừng, không ghi đè.
import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join, relative, sep } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

/** Phiên bản LeRobot mà định dạng file của bản phát hành tương thích (ADR 0002). */
export const LEROBOT_VERSION = '0.6.1';

/** Tag semver 2.0 có tiền tố `v`; cho phép bản thử (`-rc.1`), không nhận metadata build (`+…`). */
const SEMVER_TAG =
  /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?$/;

/**
 * Phiên bản trong tag, hoặc ném lỗi nếu tag sai dạng.
 * @param {string} tag
 * @returns {string}
 */
export function versionFromTag(tag) {
  if (!SEMVER_TAG.test(tag))
    throw new Error(`tag "${tag}" không đúng dạng vMAJOR.MINOR.PATCH[-pre]`);
  return tag.slice(1);
}

/** @param {string} p @returns {unknown} */
const readJson = (p) => JSON.parse(readFileSync(p, 'utf8'));

/**
 * Mọi file trong thư mục (đệ quy), đường dẫn tương đối dùng `/`, xếp theo thứ tự byte.
 * @param {string} dir
 * @returns {string[]}
 */
export function listFiles(dir) {
  /** @type {string[]} */
  const out = [];
  /** @param {string} d */
  const walk = (d) => {
    for (const e of readdirSync(d)) {
      const p = join(d, e);
      if (statSync(p).isDirectory()) walk(p);
      else out.push(relative(dir, p).split(sep).join('/'));
    }
  };
  walk(dir);
  return out.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/** @param {string} p */
const sha256 = (p) => createHash('sha256').update(readFileSync(p)).digest('hex');

/**
 * Nội dung SHA256SUMS cho mọi file trong gói (trừ chính nó).
 * @param {string} dir
 * @returns {string}
 */
export function checksums(dir) {
  return listFiles(dir)
    .filter((f) => f !== 'SHA256SUMS')
    .map((f) => `${sha256(join(dir, f))}  ${f}\n`)
    .join('');
}

/**
 * So SHA256SUMS với file thật: lệch hash, thiếu file, thừa file đều là lỗi.
 * @param {string} dir
 * @returns {string[]} danh sách lỗi, rỗng nếu khớp
 */
export function verifyPackage(dir) {
  const sums = join(dir, 'SHA256SUMS');
  if (!existsSync(sums)) return ['thiếu SHA256SUMS'];
  /** @type {Map<string, string>} */
  const want = new Map();
  for (const line of readFileSync(sums, 'utf8').split('\n')) {
    if (line === '') continue;
    const m = /^([0-9a-f]{64}) {2}(.+)$/.exec(line);
    if (!m || m[1] === undefined || m[2] === undefined) return [`dòng sai dạng: ${line}`];
    want.set(m[2], m[1]);
  }
  /** @type {string[]} */
  const out = [];
  const have = listFiles(dir).filter((f) => f !== 'SHA256SUMS');
  for (const f of have) {
    const h = want.get(f);
    if (h === undefined) out.push(`file không có trong SHA256SUMS: ${f}`);
    else if (h !== sha256(join(dir, f))) out.push(`hash lệch: ${f}`);
  }
  for (const f of want.keys()) if (!have.includes(f)) out.push(`thiếu file: ${f}`);
  return out;
}

/**
 * @typedef {{
 *   root: string;
 *   tag: string;
 *   commit: string;
 *   dist: string;
 *   sbom: string;
 *   noticeDeps: string;
 *   out: string;
 *   bridgeHosts: readonly string[];
 *   hostHeaders: { netlify: string; vercel: string };
 *   contractsVersion: number;
 * }} PackOptions
 */

/**
 * Dựng thư mục gói. Mọi kiểm tra chạy trước khi ghi byte nào.
 * @param {PackOptions} o
 * @returns {{ dir: string; version: string }}
 */
export function pack(o) {
  const version = versionFromTag(o.tag);
  const studio = /** @type {{ version: string }} */ (
    readJson(join(o.root, 'apps/studio/package.json'))
  );
  if (studio.version !== version)
    throw new Error(
      `tag ${o.tag} khác phiên bản @faibotic/studio (${studio.version}); chạy \`pnpm changeset version\` trước khi gắn tag`,
    );
  if (!/^[0-9a-f]{40}$/.test(o.commit)) throw new Error(`commit "${o.commit}" phải là SHA 40 hex`);
  if (!existsSync(join(o.dist, 'index.html')))
    throw new Error(`thiếu bản build: ${o.dist}/index.html`);
  if (!existsSync(o.sbom)) throw new Error(`thiếu SBOM: ${o.sbom}`);
  const bom = /** @type {{ bomFormat?: string; components?: unknown[] }} */ (readJson(o.sbom));
  if (bom.bomFormat !== 'CycloneDX' || !Array.isArray(bom.components))
    throw new Error(`SBOM ${o.sbom} không phải CycloneDX JSON`);
  if (!existsSync(o.noticeDeps))
    throw new Error(`thiếu danh sách dependency cho NOTICE: ${o.noticeDeps}`);
  const dir = join(o.out, `faibotic-studio-${version}`);
  if (existsSync(dir)) throw new Error(`${dir} đã có; mỗi phiên bản đóng gói đúng một lần`);
  if (existsSync(join(o.dist, 'release.json')))
    throw new Error(`${o.dist}/release.json đã có: bản build phải sạch (build lại)`);

  mkdirSync(dir, { recursive: true });
  cpSync(o.dist, join(dir, 'site'), { recursive: true });
  const release = {
    name: '@faibotic/studio',
    version,
    tag: o.tag,
    commit: o.commit,
    lerobot: LEROBOT_VERSION,
    contractsVersion: o.contractsVersion,
    bridgeHosts: [...o.bridgeHosts],
  };
  writeFileSync(join(dir, 'site/release.json'), `${JSON.stringify(release, null, 2)}\n`);
  mkdirSync(join(dir, 'host'));
  writeFileSync(join(dir, 'host/_headers'), o.hostHeaders.netlify);
  writeFileSync(join(dir, 'host/vercel.json'), o.hostHeaders.vercel);
  cpSync(join(o.root, 'LICENSE'), join(dir, 'LICENSE'));
  const notice = readFileSync(join(o.root, 'NOTICE'), 'utf8').trimEnd();
  const deps = readFileSync(o.noticeDeps, 'utf8').trim();
  writeFileSync(
    join(dir, 'NOTICE'),
    `${notice}\n\nThird-party npm packages shipped in this build:\n\n${deps}\n`,
  );
  cpSync(o.sbom, join(dir, 'sbom.cdx.json'));
  writeFileSync(join(dir, 'SHA256SUMS'), checksums(dir));
  return { dir, version };
}

/**
 * Nén thư mục gói thành `<tên>.tar.gz` lặp lại được (thứ tự tên, mtime cố định, không chủ sở hữu).
 * Cần GNU tar.
 * @param {string} dir
 * @param {number} mtimeEpoch giây, thường là thời điểm của commit
 * @returns {string} đường dẫn tarball
 */
export function tarball(dir, mtimeEpoch) {
  const file = `${dir}.tar.gz`;
  if (existsSync(file)) throw new Error(`${file} đã có`);
  const tar = spawnSync(
    'sh',
    [
      '-c',
      'tar --sort=name --mtime="@$1" --owner=0 --group=0 --numeric-owner -C "$2" -cf - "$3" | gzip -n -9 > "$4"',
      'sh',
      String(mtimeEpoch),
      dirname(dir),
      basename(dir),
      file,
    ],
    { stdio: 'inherit' },
  );
  if (tar.status !== 0) throw new Error('tar lỗi (cần GNU tar)');
  return file;
}

/** @param {string[]} args @param {string} flag */
const opt = (args, flag) => {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : undefined;
};

async function main() {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const [cmd, ...args] = process.argv.slice(2);
  if (cmd === 'verify') {
    const dir = args[0];
    if (!dir) throw new Error('dùng: release-pack.mjs verify <thư mục gói>');
    const problems = verifyPackage(dir);
    for (const p of problems) console.error(`release-pack verify: ${p}`);
    if (problems.length > 0) process.exit(1);
    console.log(`release-pack verify ok (${listFiles(dir).length - 1} file)`);
    return;
  }
  if (cmd === 'check-tag') {
    // Chạy đầu workflow phát hành để dừng sớm, trước các bước test dài.
    const tag = args[0] ?? '';
    const version = versionFromTag(tag);
    const studio = /** @type {{ version: string }} */ (
      readJson(join(root, 'apps/studio/package.json'))
    );
    if (studio.version !== version)
      throw new Error(`tag ${tag} khác phiên bản @faibotic/studio (${studio.version})`);
    console.log(`release-pack: tag ${tag} khớp @faibotic/studio ${version}`);
    return;
  }
  if (cmd !== 'pack') throw new Error('lệnh: pack | verify | check-tag');
  const need = (/** @type {string} */ f) => {
    const v = opt(args, f);
    if (v === undefined) throw new Error(`thiếu ${f}`);
    return v;
  };
  const { securityHeaders, parseBridgeHosts, BRIDGE_HOSTS_ENV } =
    await import('./vite-security-headers.ts');
  const { render } = await import('./gen-host-headers.mjs');
  // Cùng biến môi trường với lúc build để header của host khớp CSP mà bản build được kiểm.
  const bridgeHosts = parseBridgeHosts(process.env[BRIDGE_HOSTS_ENV]);
  const headers = securityHeaders(undefined, bridgeHosts);
  const rpc = readFileSync(join(root, 'packages/contracts/src/infra/rpc.ts'), 'utf8');
  const cv = /export const CONTRACTS_VERSION = (\d+);/.exec(rpc)?.[1];
  if (cv === undefined) throw new Error('không đọc được CONTRACTS_VERSION');
  const res = pack({
    root,
    tag: need('--tag'),
    commit: need('--commit'),
    dist: opt(args, '--dist') ?? join(root, 'apps/studio/dist'),
    sbom: need('--sbom'),
    noticeDeps: need('--notice-deps'),
    out: opt(args, '--out') ?? join(root, 'dist/release'),
    bridgeHosts,
    hostHeaders: { netlify: render('netlify', headers), vercel: render('vercel', headers) },
    contractsVersion: Number(cv),
  });
  console.log(`release-pack: ${res.dir}`);
  if (args.includes('--tarball')) {
    const epoch = Number(opt(args, '--mtime') ?? process.env['SOURCE_DATE_EPOCH'] ?? 0);
    console.log(`release-pack: ${tarball(res.dir, epoch)}`);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((/** @type {unknown} */ e) => {
    console.error(`release-pack: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  });
}
