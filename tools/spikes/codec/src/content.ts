// SPDX-License-Identifier: Apache-2.0
// Nội dung giả kiểu camera: nền gradient trôi, vài khối chuyển động, nhiễu hạt tất định. Nhiễu làm
// bitrate gần ảnh thật hơn so với hình phẳng; vẫn chỉ là xấp xỉ (ghi trong KET-QUA.md).

/** LCG 32 bit, tất định. */
function lcg(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

/** Bộ vẽ khung cho một camera; nhiễu tính sẵn một lần, mỗi khung dịch đi để không lặp. */
export function makePainter(
  ctx: OffscreenCanvasRenderingContext2D,
  width: number,
  height: number,
  camera: number,
): (i: number) => void {
  const rnd = lcg(1000 + camera);
  const noise = ctx.createImageData(width, height);
  for (let p = 0; p < noise.data.length; p += 4) {
    const v = Math.floor(rnd() * 255);
    noise.data[p] = v;
    noise.data[p + 1] = v;
    noise.data[p + 2] = v;
    noise.data[p + 3] = 18; // nhiễu nhẹ
  }
  const noiseCanvas = new OffscreenCanvas(width, height);
  noiseCanvas.getContext('2d')?.putImageData(noise, 0, 0);
  return (i) => {
    const g = ctx.createLinearGradient(0, 0, width, height);
    g.addColorStop(0, `hsl(${(i + camera * 90) % 360} 35% 55%)`);
    g.addColorStop(1, `hsl(${(i + 180 + camera * 90) % 360} 35% 35%)`);
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, width, height);
    for (let k = 0; k < 4; k++) {
      const t = (i + k * 40) / 60;
      ctx.fillStyle = ['#d33', '#3a3', '#36d', '#eb2'][k] ?? '#fff';
      ctx.fillRect(
        width / 2 + Math.cos(t + k) * width * 0.3 - 30,
        height / 2 + Math.sin(t * 1.3 + k) * height * 0.3 - 30,
        60,
        60,
      );
    }
    const dx = (i * 7) % width;
    ctx.drawImage(noiseCanvas, -dx, 0);
    ctx.drawImage(noiseCanvas, width - dx, 0);
    ctx.fillStyle = '#fff';
    ctx.font = '32px sans-serif';
    ctx.fillText(`cam ${camera} #${i}`, 16, 40);
  };
}
