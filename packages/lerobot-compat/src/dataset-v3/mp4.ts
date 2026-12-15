// SPDX-License-Identifier: Apache-2.0
// Đọc cấu trúc file mp4 (ISO BMFF) đủ để kiểm toàn vẹn một file video của dataset, không giải mã ảnh:
// - các box cấp đầu xếp kín file (cỡ box khớp, không thiếu đuôi) và mỗi box chứa con xếp kín box cha;
// - có `ftyp`, đúng một `moov`, có `mdat`; đúng một track video (`hdlr` = `vide`);
// - số khung = `sample_count` của `stsz` (hoặc `stz2`), khớp tổng `stts`;
// - vị trí từng khung (`stsc` + `stco`/`co64` + cỡ trong `stsz`) nằm trọn trong một `mdat`;
// - rộng, cao của sample entry đầu trong `stsd`.
// Giới hạn: không kiểm nội dung khung (lật byte giữa dữ liệu ảnh trong `mdat` không bắt được, cần checksum hoặc giải
// mã); mp4 phân mảnh (`mvex`/`moof`, Mediabunny và FFmpeg mặc định không ghi) bị coi là không kiểm được.

/** Lỗi cấu trúc mp4; thông điệp tiếng Việt, không gồm đường dẫn (bên gọi thêm). */
export class Mp4StructureError extends Error {
  override readonly name = 'Mp4StructureError';
}

/** Track video đã đọc. */
export interface Mp4VideoTrack {
  /** Số khung (sample) của track. */
  readonly frames: number;
  readonly width: number;
  readonly height: number;
  /** Loại sample entry đầu (`avc1`, `av01`, `hvc1`…). */
  readonly codec: string;
  /** `timescale` của `mdhd` và tổng thời lượng theo `stts` (đơn vị timescale). */
  readonly timescale: number;
  readonly duration: number;
}

interface Box {
  readonly type: string;
  /** Vị trí đầu box và đầu nội dung (sau header), cuối box (không gồm). */
  readonly start: number;
  readonly body: number;
  readonly end: number;
}

function fail(msg: string): never {
  throw new Mp4StructureError(msg);
}

function fourcc(b: Uint8Array, o: number): string {
  return String.fromCharCode(b[o] ?? 0, b[o + 1] ?? 0, b[o + 2] ?? 0, b[o + 3] ?? 0);
}

/** Các box con trong `[from, to)`, phải xếp kín đoạn này. */
function children(b: Uint8Array, dv: DataView, from: number, to: number, where: string): Box[] {
  const out: Box[] = [];
  let o = from;
  while (o < to) {
    if (to - o < 8) fail(`${where}: còn ${to - o} byte lẻ ở vị trí ${o}, không đủ header box`);
    let size = dv.getUint32(o);
    const type = fourcc(b, o + 4);
    let body = o + 8;
    if (size === 1) {
      if (to - o < 16) fail(`${where}: box '${type}' ở vị trí ${o} thiếu cỡ 64 bit`);
      const big = dv.getBigUint64(o + 8);
      if (big > BigInt(Number.MAX_SAFE_INTEGER)) fail(`${where}: box '${type}' cỡ quá lớn`);
      size = Number(big);
      body = o + 16;
    } else if (size === 0) {
      size = to - o; // tới hết vùng chứa
    }
    if (size < body - o) fail(`${where}: box '${type}' ở vị trí ${o} có cỡ ${size} nhỏ hơn header`);
    if (o + size > to) {
      fail(
        `${where}: box '${type}' ở vị trí ${o} khai cỡ ${size} byte, vượt cuối vùng chứa ${to} (file bị cắt?)`,
      );
    }
    out.push({ type, start: o, body, end: o + size });
    o += size;
  }
  return out;
}

function only(list: readonly Box[], type: string, where: string): Box {
  const found = list.filter((x) => x.type === type);
  if (found.length !== 1) fail(`${where}: cần đúng một box '${type}', có ${found.length}`);
  return found[0] as Box;
}

function need(box: Box, n: number, where: string): void {
  if (box.end - box.body < n) fail(`${where}: box '${box.type}' ngắn hơn ${n} byte`);
}

/** Đọc và kiểm cấu trúc một file mp4; trả track video duy nhất. Lỗi thì ném `Mp4StructureError`. */
export function inspectMp4(file: Uint8Array): Mp4VideoTrack {
  if (file.byteLength === 0) fail('file rỗng');
  const dv = new DataView(file.buffer, file.byteOffset, file.byteLength);
  const top = children(file, dv, 0, file.byteLength, 'cấp đầu');
  if (top[0]?.type !== 'ftyp') fail(`box đầu tiên là '${top[0]?.type ?? ''}', cần 'ftyp'`);
  const moov = only(top, 'moov', 'cấp đầu');
  const mdats = top.filter((x) => x.type === 'mdat');
  if (mdats.length === 0) fail("thiếu box 'mdat'");
  if (top.some((x) => x.type === 'moof')) fail('mp4 phân mảnh (moof): chưa hỗ trợ kiểm');

  const kids = (box: Box): Box[] => children(file, dv, box.body, box.end, box.type);
  const moovKids = kids(moov);
  if (moovKids.some((x) => x.type === 'mvex')) fail('mp4 phân mảnh (mvex): chưa hỗ trợ kiểm');
  const videos: Box[] = [];
  for (const trak of moovKids.filter((x) => x.type === 'trak')) {
    const mdia = only(kids(trak), 'mdia', 'trak');
    const hdlr = only(kids(mdia), 'hdlr', 'mdia');
    need(hdlr, 12, 'hdlr');
    if (fourcc(file, hdlr.body + 8) === 'vide') videos.push(mdia);
  }
  if (videos.length !== 1) fail(`cần đúng một track video, có ${videos.length}`);
  const mdia = videos[0] as Box;
  const mdiaKids = kids(mdia);
  const mdhd = only(mdiaKids, 'mdhd', 'mdia');
  need(mdhd, 24, 'mdhd');
  const timescale = dv.getUint32(mdhd.body + (file[mdhd.body] === 1 ? 20 : 12));
  const stbl = only(kids(only(mdiaKids, 'minf', 'mdia')), 'stbl', 'minf');
  const st = kids(stbl);

  // stsd: sample entry đầu (VisualSampleEntry: 8 byte SampleEntry + 16 byte + rộng, cao).
  const stsd = only(st, 'stsd', 'stbl');
  need(stsd, 8, 'stsd');
  if (dv.getUint32(stsd.body + 4) < 1) fail('stsd không có sample entry');
  const entry = children(file, dv, stsd.body + 8, stsd.end, 'stsd')[0];
  if (entry === undefined) fail('stsd không có sample entry');
  need(entry, 28, `sample entry '${entry.type}'`);
  const width = dv.getUint16(entry.body + 24);
  const height = dv.getUint16(entry.body + 26);

  // stsz / stz2: số khung và cỡ từng khung.
  const stszBox = st.find((x) => x.type === 'stsz');
  const stz2Box = st.find((x) => x.type === 'stz2');
  if ((stszBox === undefined) === (stz2Box === undefined))
    fail('stbl cần đúng một trong stsz, stz2');
  let frames: number;
  let sizeOf: (i: number) => number;
  if (stszBox !== undefined) {
    need(stszBox, 12, 'stsz');
    const fixed = dv.getUint32(stszBox.body + 4);
    frames = dv.getUint32(stszBox.body + 8);
    if (fixed === 0) {
      if (stszBox.end - stszBox.body - 12 < frames * 4)
        fail(`stsz khai ${frames} khung mà bảng cỡ thiếu`);
      sizeOf = (i) => dv.getUint32(stszBox.body + 12 + i * 4);
    } else sizeOf = () => fixed;
  } else {
    const z = stz2Box as Box;
    need(z, 12, 'stz2');
    const field = file[z.body + 7] ?? 0;
    frames = dv.getUint32(z.body + 8);
    if (field !== 4 && field !== 8 && field !== 16) fail(`stz2 field_size ${field} không hợp lệ`);
    if ((z.end - z.body - 12) * 8 < frames * field)
      fail(`stz2 khai ${frames} khung mà bảng cỡ thiếu`);
    const at = z.body + 12;
    sizeOf =
      field === 16
        ? (i) => dv.getUint16(at + i * 2)
        : field === 8
          ? (i) => file[at + i] ?? 0
          : (i) => ((file[at + (i >> 1)] ?? 0) >> (i % 2 === 0 ? 4 : 0)) & 0xf;
  }
  if (frames < 1) fail('track video không có khung nào');

  // stts: tổng số khung theo thời gian phải bằng stsz.
  const stts = only(st, 'stts', 'stbl');
  need(stts, 8, 'stts');
  const sttsN = dv.getUint32(stts.body + 4);
  if (stts.end - stts.body - 8 < sttsN * 8) fail(`stts khai ${sttsN} mục mà bảng thiếu`);
  let timed = 0;
  let duration = 0;
  for (let i = 0; i < sttsN; i++) {
    const count = dv.getUint32(stts.body + 8 + i * 8);
    timed += count;
    duration += count * dv.getUint32(stts.body + 12 + i * 8);
  }
  if (timed !== frames) fail(`stts có ${timed} khung, stsz có ${frames}`);

  // stsc + stco/co64: vị trí từng khung phải nằm trọn trong một mdat.
  const stsc = only(st, 'stsc', 'stbl');
  need(stsc, 8, 'stsc');
  const stscN = dv.getUint32(stsc.body + 4);
  if (stsc.end - stsc.body - 8 < stscN * 12) fail(`stsc khai ${stscN} mục mà bảng thiếu`);
  const stco = st.find((x) => x.type === 'stco');
  const co64 = st.find((x) => x.type === 'co64');
  if ((stco === undefined) === (co64 === undefined)) fail('stbl cần đúng một trong stco, co64');
  const co = (stco ?? co64) as Box;
  need(co, 8, co.type);
  const chunks = dv.getUint32(co.body + 4);
  const wide = co.type === 'co64';
  if (co.end - co.body - 8 < chunks * (wide ? 8 : 4))
    fail(`${co.type} khai ${chunks} chunk mà bảng thiếu`);
  const chunkOffset = (c: number): number =>
    wide ? Number(dv.getBigUint64(co.body + 8 + c * 8)) : dv.getUint32(co.body + 8 + c * 4);
  const inMdat = (from: number, to: number): boolean =>
    mdats.some((m) => from >= m.body && to <= m.end);
  let sample = 0;
  for (let e = 0; e < stscN; e++) {
    const first = dv.getUint32(stsc.body + 8 + e * 12);
    const perChunk = dv.getUint32(stsc.body + 12 + e * 12);
    const next = e + 1 < stscN ? dv.getUint32(stsc.body + 8 + (e + 1) * 12) : chunks + 1;
    if (first < 1 || next <= first || next > chunks + 1) fail(`stsc mục ${e} không hợp lệ`);
    for (let c = first; c < next; c++) {
      let off = chunkOffset(c - 1);
      for (let s = 0; s < perChunk; s++) {
        if (sample >= frames) fail(`stsc trỏ tới nhiều hơn ${frames} khung`);
        const size = sizeOf(sample);
        if (!inMdat(off, off + size))
          fail(`khung ${sample} (byte ${off}…${off + size}) nằm ngoài mdat (file bị cắt?)`);
        off += size;
        sample += 1;
      }
    }
  }
  if (sample !== frames) fail(`stsc/${co.type} trỏ tới ${sample} khung, stsz có ${frames}`);
  return { frames, width, height, codec: entry.type, timescale, duration };
}
