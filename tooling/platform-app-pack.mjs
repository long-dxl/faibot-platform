// SPDX-License-Identifier: Apache-2.0
// Đóng gói Platform bản dùng thử (build `PLATFORM_APP=1`) để web đặt tại /platform/app/.
//
//   node tooling/platform-app-pack.mjs --dist <bản build> --commit <sha> --sbom <cyclonedx.json> \
//        --notice-deps <notice-deps.txt> --out <thư mục gói>
//   node tooling/platform-app-pack.mjs --check <thư mục gói>   (chỉ quét chữ cấm, xem trialTextProblems)
//
// Thư mục gói: site/ (bản build + NOTICE.txt, THIRD_PARTY.txt, LICENSE.txt, licenses/OFL-*.txt của font,
// platform-app.json), HEADERS.md (header
// web phải đặt), sbom.cdx.json, SHA256SUMS (định dạng `sha256sum -c`). Kiểm bản build dưới CSP của bản dùng thử
// trước khi ghi; thư mục gói đã có thì dừng, không ghi đè.
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { evalUses, htmlProblems, parseCsp } from './check-dist-csp.mjs';
import { LEROBOT_VERSION, checksums, listFiles } from './release-pack.mjs';

/**
 * Đọc JSON thành `unknown` để nơi gọi tự khai kiểu.
 * @param {string} text
 * @returns {unknown}
 */
const parseJson = (text) => JSON.parse(text);

/**
 * Robot ảo có trong bản dùng thử (loại follower của Studio, `TRIAL_FOLLOWER_TYPES` ở apps/studio/src/runtime/robots.ts).
 * Faibot M1 bản đầy đủ không có: bản build không đóng gói cảnh và lưới 3D của nó.
 */
export const TRIAL_ROBOTS = [{ type: 'so101_follower', label: 'SO-101' }];

/** Lưới 3D duy nhất được có trong bản dùng thử: SO-101 (Faibot M1 bản gọn dùng khung thay thế, không có lưới). */
const TRIAL_GLB = /(?:^|\/)so101-[^/]*\.glb$/;

/** Font đóng gói và file OFL đi kèm (nguồn trong repo -> đích trong site/). */
export const TRIAL_FONT_LICENSES = [
  { src: 'packages/ui-tokens/fonts/montserrat/OFL.txt', dest: 'licenses/OFL-montserrat.txt' },
  {
    src: 'packages/ui-tokens/fonts/jetbrains-mono/OFL.txt',
    dest: 'licenses/OFL-jetbrains-mono.txt',
  },
];

/** Mục của NOTICE gốc nói về phần không có trong bản dùng thử (mỗi chuỗi nằm ở dòng đầu hoặc thân mục). */
const TRIAL_NOTICE_DROP = [
  'packages/sim/assets/m1/m1.glb',
  'packages/sim/assets/m1-lite/m1-lite.glb',
  'python/lerobot-robot-faibot-m1-lite',
  'services/policy-bridge',
];

/**
 * NOTICE.txt của bản dùng thử từ NOTICE gốc: bỏ các mục về tài sản không đóng gói (lưới Faibot M1, M1 bản gọn,
 * plugin Python, bridge), trỏ license font và SO-101 tới file nằm trong site/. Ném lỗi khi NOTICE gốc đổi cấu trúc
 * mà phép thay không còn khớp, để không lặng lẽ ghi sai đường dẫn.
 * @param {string} notice
 * @returns {string}
 */
export function trialNoticeText(notice) {
  const parts = notice.trimEnd().split(/\n\n(?=- )/);
  const head = parts.shift() ?? '';
  const last = parts.pop() ?? '';
  const [lastItem, ...tail] = last.split(/\n\n(?!- )/);
  const items = [...parts, lastItem ?? ''].filter(
    (t) => !TRIAL_NOTICE_DROP.some((m) => t.includes(m)),
  );
  const fontOld =
    'license\n  text in packages/ui-tokens/fonts/montserrat/OFL.txt and\n  packages/ui-tokens/fonts/jetbrains-mono/OFL.txt.';
  const fontNew = `license\n  text in ${TRIAL_FONT_LICENSES.map((f) => f.dest).join(' and\n  ')} of this site.`;
  const so101Old = 'with the\n  Apache License 2.0 text next to it in so101-LICENSE.txt.';
  const so101New = 'with the\n  Apache License 2.0 text in LICENSE.txt of this site.';
  const out = items.map((t) => t.replace(fontOld, fontNew).replace(so101Old, so101New));
  if (!out.some((t) => t.includes(fontNew)))
    throw new Error('NOTICE: không thấy đoạn license font để trỏ vào site/');
  if (!out.some((t) => t.includes(so101New)))
    throw new Error('NOTICE: không thấy đoạn license SO-101 để trỏ vào site/');
  const text = [
    head
      .replace('Faibotic Core', 'Platform (trial build)')
      .replace('(see LICENSE)', '(see LICENSE.txt)'),
    ...out,
    ...tail,
  ].join('\n\n');
  for (const m of TRIAL_NOTICE_DROP)
    if (text.includes(m)) throw new Error(`NOTICE bản dùng thử còn nhắc ${m}`);
  return `${text}\n`;
}

/** connect-src duy nhất của bản dùng thử. */
export const TRIAL_CONNECT_SRC = ["'self'"];

/**
 * Lỗi của header bản dùng thử (rỗng nếu đạt): connect-src chỉ 'self', không nguồn nới lỏng, WebSerial và WebUSB tắt.
 * @param {Record<string, string>} headers
 * @returns {string[]}
 */
export function trialPolicyProblems(headers) {
  /** @type {string[]} */
  const out = [];
  const csp = parseCsp(headers['Content-Security-Policy'] ?? '');
  const connect = csp.get('connect-src') ?? [];
  if (connect.length !== 1 || connect[0] !== "'self'")
    out.push(`connect-src phải chỉ là 'self', có "${connect.join(' ')}"`);
  for (const [d, values] of csp)
    for (const v of values)
      if (/^'unsafe-|^'strict-dynamic'$|^\*$|^(?:https?|wss?):/.test(v)) out.push(`${d}: có ${v}`);
  const want = { 'default-src': "'self'", 'object-src': "'none'", 'frame-ancestors': "'self'" };
  for (const [d, v] of Object.entries(want))
    if ((csp.get(d) ?? []).join(' ') !== v) out.push(`${d} phải là ${v}`);
  const pp = (headers['Permissions-Policy'] ?? '').split(',').map((s) => s.trim());
  for (const w of ['serial=()', 'usb=()', 'camera=(self)'])
    if (!pp.includes(w)) out.push(`Permissions-Policy: thiếu ${w}`);
  return out;
}

/**
 * Lỗi của bản build dưới CSP (index.html, eval trong JS) và thiếu policy mẫu.
 * @param {string} dist
 * @returns {string[]}
 */
export function trialDistProblems(dist) {
  const index = join(dist, 'index.html');
  if (!existsSync(index)) return [`không có ${index}`];
  const html = readFileSync(index, 'utf8');
  const out = htmlProblems(html).map((p) => `index.html: ${p}`);
  if (!/(?:src|href)="\/platform\/app\//.test(html))
    out.push('index.html: tài nguyên không nằm dưới /platform/app/ (thiếu PLATFORM_APP=1?)');
  for (const f of listFiles(dist).filter((x) => /\.m?js$/.test(x)))
    for (const u of evalUses(readFileSync(join(dist, f), 'utf8')))
      out.push(`${f}: ${u.name} ×${u.count} cần 'unsafe-eval'`);
  for (const f of listFiles(dist).filter((x) => /\.glb$/.test(x) && !TRIAL_GLB.test(x)))
    out.push(`${f}: lưới 3D không thuộc bản dùng thử (chỉ có SO-101)`);
  for (const f of listFiles(dist).filter((x) => /(?:^|\/)m1-scene-[^/]*\.js$/.test(x)))
    out.push(`${f}: cảnh Faibot M1 bản đầy đủ không thuộc bản dùng thử`);
  for (const f of ['demo/policy-mau/model.onnx', 'demo/policy-mau/model.policy.json'])
    if (!existsSync(join(dist, f))) out.push(`thiếu ${f}`);
  return out;
}

/** Cụm chữ không được có ở bất kỳ file văn bản nào của gói công khai. */
export const TRIAL_BANNED_PHRASES = ['Faibotic Platform', 'qua cổng USB'];

/** File coi là văn bản khi quét chữ (lưới, wasm, onnx, font là nhị phân, bỏ qua). */
const TEXT_FILE = /\.(?:m?js|cjs|css|html?|txt|json|md|svg|webmanifest|xml|map)$/;

/**
 * "Studio" trong file văn bản (HTML, NOTICE, THIRD_PARTY, JSON, Markdown): đứng thành từ riêng, tức không liền chữ
 * cái, chữ số, `_` hay `$` ở hai bên. "TheRobotStudio", "useStudio", "StudioSnapshot" không bị bắt.
 */
const STUDIO_WORD = /(?<![\p{L}\p{N}_$])Studio(?![\p{L}\p{N}_$])/gu;

/**
 * "Studio" là chữ người dùng thấy trong JS đã minify: nằm ở mép một chuỗi literal hay chữ JSX. Bên trái là dấu nháy
 * (`"`, `'`, `` ` ``), `>` hoặc khoảng trắng; bên phải là khoảng trắng, dấu nháy, `<`, hoặc một dấu câu `.,:;!?)` mà
 * ngay sau nó là khoảng trắng, dấu nháy hay hết file. Bỏ qua khi đứng sau `new `, `class `, `extends `,
 * `instanceof `, `typeof ` (định danh lớp còn giữ tên). Định danh đã minify luôn liền dấu `(`, `.`, `,`, `=`, `{`...
 * nên không khớp.
 */
const STUDIO_JS =
  /(?<!(?:new|class|extends|instanceof|typeof) )(?<=["'`>\s])Studio(?=[\s"'`<]|[.,:;!?)](?:[\s"'`<]|$))/gu;

/**
 * Chỗ còn chữ cấm trong một file văn bản của gói: "Faibotic Platform", "qua cổng USB", và "Studio" hiển thị
 * (luật JS cho `.js/.mjs/.cjs`, luật từ riêng cho file còn lại).
 * @param {string} name tên file (để chọn luật và ghi vào lỗi)
 * @param {string} text
 * @returns {string[]}
 */
export function trialTextProblems(name, text) {
  /** @type {string[]} */
  const out = [];
  /** @param {number} i @param {number} n */
  const around = (i, n) =>
    JSON.stringify(text.slice(Math.max(0, i - 30), i + n + 30).replace(/\s+/g, ' '));
  for (const p of TRIAL_BANNED_PHRASES)
    for (let i = text.indexOf(p); i >= 0; i = text.indexOf(p, i + 1))
      out.push(`${name}: còn "${p}" ở ${around(i, p.length)}`);
  const re = /\.[cm]?js$/.test(name) ? STUDIO_JS : STUDIO_WORD;
  for (const m of text.matchAll(re)) out.push(`${name}: còn chữ "Studio" ở ${around(m.index, 6)}`);
  return out;
}

/**
 * Quét mọi file văn bản dưới `dir` (bản build hay thư mục gói đã đóng). Riêng `sbom.cdx.json` chỉ quét phần mô tả
 * ứng dụng (`metadata.component`), không quét mô tả của gói bên thứ ba.
 * @param {string} dir
 * @returns {string[]}
 */
export function trialDirTextProblems(dir) {
  /** @type {string[]} */
  const out = [];
  for (const f of listFiles(dir).filter((x) => TEXT_FILE.test(x))) {
    const text = readFileSync(join(dir, f), 'utf8');
    if (/(?:^|\/)sbom\.cdx\.json$/.test(f)) {
      const bom = /** @type {{ metadata?: { component?: unknown } }} */ (parseJson(text));
      out.push(
        ...trialTextProblems(
          `${f}#metadata.component`,
          JSON.stringify(bom.metadata?.component ?? {}),
        ),
      );
    } else out.push(...trialTextProblems(f, text));
  }
  return out;
}

/**
 * @typedef {{ name?: string; group?: string; version?: string; purl?: string;
 *   licenses?: { license?: { id?: string; name?: string }; expression?: string }[] }} BomComponent
 */

/**
 * THIRD_PARTY.txt từ SBOM CycloneDX: mỗi gói một dòng, tên@phiên bản và license, xếp theo tên.
 * @param {{ bomFormat?: string; components?: BomComponent[] }} bom
 * @returns {string}
 */
export function thirdPartyText(bom) {
  if (bom.bomFormat !== 'CycloneDX' || !Array.isArray(bom.components))
    throw new Error('SBOM không phải CycloneDX JSON');
  const lines = bom.components
    .map((c) => {
      const name = c.group ? `${c.group}/${c.name ?? ''}` : (c.name ?? '');
      const lic =
        (c.licenses ?? [])
          .map((l) => l.expression ?? l.license?.id ?? l.license?.name ?? '')
          .filter((s) => s !== '')
          .join(' AND ') || 'không khai license';
      return `${name}@${c.version ?? '?'}  ${lic}`;
    })
    .filter((l, i, a) => a.indexOf(l) === i)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return (
    'Third-party software in Platform (trial build), from the CycloneDX SBOM\n' +
    '(sbom.cdx.json). Package@version, then its declared license.\n\n' +
    `${lines.join('\n')}\n`
  );
}

/**
 * HEADERS.md cho bên web.
 * @param {Record<string, string>} headers
 * @param {string} commit
 * @returns {string}
 */
export function headersDoc(headers, commit) {
  const rows = Object.entries(headers)
    .map(([k, v]) => `${k}: ${v}`)
    .join('\n');
  return `# Header cho /platform/app/

Bản build: commit \`${commit}\`. Đặt cho mọi đường dẫn dưới \`/platform/app/\` (cả file tĩnh lẫn trang trả về
index.html). Header là nguồn duy nhất của CSP: không thêm thẻ meta CSP, không nới.

\`\`\`
${rows}
\`\`\`

Không đặt Cross-Origin-Opener-Policy hay Cross-Origin-Embedder-Policy (bản thường cũng không bật).

## Ghi chú

- \`connect-src 'self'\`: trang chỉ gọi về chính origin. Không có analytics, không đăng nhập Hugging Face, không upload,
  không HF Jobs; Platform cũng không cần máy chủ nào ngoài host tĩnh.
- \`script-src 'wasm-unsafe-eval'\`: ONNX Runtime Web (chạy policy mẫu bằng WebAssembly). Không có 'unsafe-eval'.
- \`Permissions-Policy: serial=()\`: bản dùng thử chỉ chạy robot ảo, trình duyệt không cho mở cổng USB.
  \`camera=(self)\`: dùng được webcam của máy, ảnh không rời trình duyệt.
- \`frame-ancestors 'self'\`: trang web cùng origin nhúng được bằng iframe. Khi nhúng, iframe cần
  \`allow="camera"\` nếu muốn dùng webcam.
- Định tuyến: trang con của app (ví dụ \`/platform/app/thiet-bi\`) là đường dẫn phía trình duyệt. Mọi đường dẫn dưới
  \`/platform/app/\` không khớp file tĩnh phải trả \`/platform/app/index.html\` (mã 200).
- MIME: \`.wasm\` phải là \`application/wasm\`; \`.onnx\` để \`application/octet-stream\`.
- Cache: \`/platform/app/assets/*\` có hash trong tên, cache lâu được (\`immutable\`); \`index.html\` không cache.
`;
}

/**
 * @typedef {{ root: string; dist: string; commit: string; sbom: string; noticeDeps: string; out: string;
 *   headers: Record<string, string> }} TrialPackOptions
 */

/**
 * Dựng thư mục gói. Mọi kiểm tra chạy trước khi ghi byte nào.
 * @param {TrialPackOptions} o
 * @returns {string} thư mục gói
 */
export function packTrial(o) {
  if (!/^[0-9a-f]{40}$/.test(o.commit)) throw new Error(`commit "${o.commit}" phải là SHA 40 hex`);
  const problems = [
    ...trialPolicyProblems(o.headers).map((p) => `header: ${p}`),
    ...trialDistProblems(o.dist),
  ];
  if (problems.length > 0) throw new Error(problems.join('\n'));
  if (!existsSync(o.sbom)) throw new Error(`thiếu SBOM: ${o.sbom}`);
  const bom = /** @type {{ bomFormat?: string; components?: BomComponent[] }} */ (
    parseJson(readFileSync(o.sbom, 'utf8'))
  );
  const third = thirdPartyText(bom);
  if (!existsSync(o.noticeDeps)) throw new Error(`thiếu danh sách dependency: ${o.noticeDeps}`);
  if (existsSync(o.out)) throw new Error(`${o.out} đã có; mỗi commit đóng gói một lần`);
  const notice = readFileSync(join(o.root, 'NOTICE'), 'utf8');
  const deps = readFileSync(o.noticeDeps, 'utf8').trim();
  const noticeText = `${trialNoticeText(notice)}\n${deps}\n`;
  const meta = {
    name: 'Platform (bản dùng thử)',
    commit: o.commit,
    base: '/platform/app/',
    lerobot: LEROBOT_VERSION,
    source: 'robot ảo',
    robots: TRIAL_ROBOTS,
  };
  const metaText = `${JSON.stringify(meta, null, 2)}\n`;
  const headersText = headersDoc(o.headers, o.commit);
  const words = [
    ...trialDirTextProblems(o.dist),
    ...trialTextProblems('site/NOTICE.txt', noticeText),
    ...trialTextProblems('site/THIRD_PARTY.txt', third),
    ...trialTextProblems('site/platform-app.json', metaText),
    ...trialTextProblems('HEADERS.md', headersText),
    ...trialTextProblems(
      'sbom.cdx.json#metadata.component',
      JSON.stringify(
        /** @type {{ metadata?: { component?: unknown } }} */ (bom).metadata?.component ?? {},
      ),
    ),
  ];
  if (words.length > 0) throw new Error(words.join('\n'));

  const site = join(o.out, 'site');
  mkdirSync(o.out, { recursive: true });
  cpSync(o.dist, site, { recursive: true });
  writeFileSync(join(site, 'NOTICE.txt'), noticeText);
  writeFileSync(join(site, 'THIRD_PARTY.txt'), third);
  cpSync(join(o.root, 'LICENSE'), join(site, 'LICENSE.txt'));
  for (const f of TRIAL_FONT_LICENSES) {
    mkdirSync(join(site, f.dest, '..'), { recursive: true });
    cpSync(join(o.root, f.src), join(site, f.dest));
  }
  writeFileSync(join(site, 'platform-app.json'), metaText);
  writeFileSync(join(o.out, 'HEADERS.md'), headersText);
  cpSync(o.sbom, join(o.out, 'sbom.cdx.json'));
  writeFileSync(join(o.out, 'SHA256SUMS'), checksums(o.out));
  return o.out;
}

/** @param {string[]} args @param {string} flag */
const opt = (args, flag) => {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : undefined;
};

async function main() {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const args = process.argv.slice(2);
  const check = opt(args, '--check');
  if (check !== undefined) {
    const p = trialDirTextProblems(check);
    if (p.length > 0) throw new Error(`gói còn chữ cấm (${p.length} chỗ):\n${p.join('\n')}`);
    console.log(`platform-app-pack: ${check} không còn chữ cấm`);
    return;
  }
  const need = (/** @type {string} */ f) => {
    const v = opt(args, f);
    if (v === undefined) throw new Error(`thiếu ${f}`);
    return v;
  };
  const { platformAppHeaders } = await import('./platform-app.ts');
  const dir = packTrial({
    root,
    dist: need('--dist'),
    commit: need('--commit'),
    sbom: need('--sbom'),
    noticeDeps: need('--notice-deps'),
    out: need('--out'),
    headers: platformAppHeaders(),
  });
  console.log(`platform-app-pack: ${dir} (${listFiles(dir).length} file)`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((/** @type {unknown} */ e) => {
    console.error(`platform-app-pack: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  });
}
