// SPDX-License-Identifier: Apache-2.0
// Gắn 15 khớp của Faibot M1 v0.5 (tay AM-ARM200 6+1) vào node của `m1.glb` theo cây `tree.gen.ts` (sinh từ joints.json của repo robot).
// Không cần FK: node khớp quay đặt `quaternion.setFromAxisAngle(trục, góc)`; hàm động của kẹp quay
// `% / 100 · openRad` quanh trục kẹp (kẹp gốc AM-ARM200); lift tịnh tiến dọc trục tính từ gốc node trong GLB. Tách khỏi phần WebGL để test được trong Node (đọc GLB thật, không cần GPU).
import { Quaternion, Vector3, type Object3D } from 'three';
// Đổi sang `@faibotic/sim` khi lane m1-sim gộp (index.ts của sim xuất lại tree.gen.ts).
// eslint-disable-next-line faibotic/boundaries -- chờ index.ts của sim xuất lại tree.gen.ts (lane m1-sim)
import {
  M1_NODES,
  M1_TREE_JOINTS,
  type M1TreeJointGen,
} from '../../../../../packages/sim/src/m1/tree.gen.ts';

/** Tên 15 khớp theo thứ tự của `tree.gen.ts` (lift trước, rồi tay trái, tay phải). */
export const M1_TWIN_JOINTS: readonly string[] = M1_TREE_JOINTS.map((j) => j.name);

/** Tư thế 0: mọi khớp 0 (lift 0 m, kẹp 0 %). */
export const M1_ZERO_POSE: Readonly<Record<string, number>> = Object.freeze(
  Object.fromEntries(M1_TWIN_JOINTS.map((n) => [n, 0])),
);

interface Bound {
  readonly joint: M1TreeJointGen;
  readonly node: Object3D;
  readonly axis: Vector3;
  /** Vị trí node ở tư thế 0 trong hệ node cha (lấy từ GLB). */
  readonly origin: Vector3;
}

/** Cây khớp đã gắn vào cảnh. */
export interface M1Rig {
  /** Node gốc `m1`. */
  readonly root: Object3D;
  /**
   * Đặt tư thế: rad cho khớp quay, m cho lift, 0–100 cho kẹp. Khớp thiếu giữ giá trị trước; tên lạ và số không
   * hữu hạn bị bỏ qua. Không kẹp theo giới hạn mềm: twin vẽ đúng số runtime báo. Trả `true` nếu có node đổi.
   */
  apply(q: Readonly<Record<string, number>>): boolean;
  /** Giá trị hiện tại của từng khớp. */
  values(): Readonly<Record<string, number>>;
}

/** Lỗi khi GLB không khớp cây khớp đã ghim. */
export class M1RigError extends Error {
  override readonly name = 'M1RigError';
}

/**
 * Gắn cây khớp vào cảnh đã nạp từ `m1.glb`. Gốc `m1` trong GLB quay hệ CAD (z lên) sang glTF (y lên); `zUp = true`
 * bỏ phép quay đó để cảnh dùng thẳng hệ CAD như twin SO-101 (x trước, y trái, z lên).
 */
export function bindM1Rig(scene: Object3D, opts: { readonly zUp?: boolean } = {}): M1Rig {
  const root = scene.getObjectByName('m1');
  if (!root) throw new M1RigError('m1.glb thiếu node gốc "m1"');
  if (opts.zUp ?? true) root.quaternion.identity();
  for (const n of M1_NODES) {
    if (n.placeholder) continue;
    const ob = root.name === n.name ? root : root.getObjectByName(n.name);
    if (!ob) throw new M1RigError(`m1.glb thiếu node "${n.name}"`);
    const parent = ob.parent?.name ?? null;
    if (n.parent !== null && parent !== n.parent) {
      throw new M1RigError(
        `node "${n.name}" có cha "${String(parent)}", cây ghim là "${n.parent}"`,
      );
    }
  }
  const bound: Bound[] = M1_TREE_JOINTS.map((joint) => {
    const node = root.getObjectByName(joint.node);
    if (!node) throw new M1RigError(`m1.glb thiếu node "${joint.node}" của khớp ${joint.name}`);
    if (!node.quaternion.equals(new Quaternion())) {
      throw new M1RigError(`node khớp "${joint.node}" đang quay ở tư thế 0`);
    }
    const axis = new Vector3(...joint.axis).normalize();
    return { joint, node, axis, origin: node.position.clone() };
  });
  const cur: Record<string, number> = { ...M1_ZERO_POSE };

  const place = (b: Bound, v: number) => {
    const { joint, node, axis, origin } = b;
    if (joint.unit === 'rad') {
      node.quaternion.setFromAxisAngle(axis, v);
    } else if (joint.unit === 'pct' && joint.openRad !== undefined) {
      // kẹp AM-ARM200: 0 % hai ngón chạm, 100 % hàm động mở openRad quanh trục kẹp
      node.quaternion.setFromAxisAngle(axis, (v / 100) * joint.openRad);
    } else {
      // lift: m; kẹp trượt (bản cũ): % của hành trình ngón (0 đóng, 100 mở), trượt dọc trục node.
      const d = joint.unit === 'pct' ? (v / 100) * (joint.travelM ?? 0) : v;
      node.position.copy(origin).addScaledVector(axis, d);
    }
    node.updateMatrix();
  };
  bound.forEach((b) => place(b, 0));

  return {
    root,
    apply(q) {
      let changed = false;
      for (const b of bound) {
        const v = q[b.joint.name];
        if (typeof v !== 'number' || !Number.isFinite(v) || v === cur[b.joint.name]) continue;
        cur[b.joint.name] = v;
        place(b, v);
        changed = true;
      }
      return changed;
    },
    values: () => ({ ...cur }),
  };
}
