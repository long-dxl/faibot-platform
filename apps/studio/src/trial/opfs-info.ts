// SPDX-License-Identifier: Apache-2.0
// Đọc tóm tắt `meta/info.json` (LeRobotDataset v3.0) của một dataset trong OPFS (`datasets/<ns>/<tên>`).

export interface DatasetInfoSummary {
  readonly robotType: string;
  readonly episodes: number;
  readonly frames: number;
  readonly fps: number;
}

/** Tóm tắt từ nội dung `info.json`; sai dạng thì `null`. */
export function summarizeInfo(raw: unknown): DatasetInfoSummary | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const o = raw as Record<string, unknown>;
  const n = (v: unknown): number | null =>
    typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null;
  const episodes = n(o['total_episodes']);
  const frames = n(o['total_frames']);
  const fps = n(o['fps']);
  if (episodes === null || frames === null || fps === null) return null;
  return {
    robotType: typeof o['robot_type'] === 'string' ? o['robot_type'] : 'không rõ',
    episodes,
    frames,
    fps,
  };
}

/** Đọc `meta/info.json` của `repoId` trong OPFS; không có hoặc sai dạng thì `null`. */
export async function readDatasetInfo(repoId: string): Promise<DatasetInfoSummary | null> {
  const [ns, name] = repoId.split('/');
  if (ns === undefined || name === undefined) return null;
  try {
    let dir = await navigator.storage.getDirectory();
    for (const part of ['datasets', ns, name, 'meta']) dir = await dir.getDirectoryHandle(part);
    const file = await (await dir.getFileHandle('info.json')).getFile();
    return summarizeInfo(JSON.parse(await file.text()));
  } catch {
    return null;
  }
}
