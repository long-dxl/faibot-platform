// SPDX-License-Identifier: Apache-2.0
// Cảnh 3D của digital twin SO-101. Chỉ được nạp lười (`import()`) khi màn Teleop hiện twin, để `three`
// không nằm trong bundle ban đầu.
//
// Chuyển từ mô phỏng F012 của repo web Faibotic, commit 3cb1bf1, `src/components/sim/sim-app.ts`
// (Apache-2.0): giữ ánh sáng, bàn, lưới 5 cm, vật liệu, camera orbit và cách giải phóng tài nguyên;
// bỏ khối, hộp, tay nắm kéo, camera cổ tay và điều khiển bàn phím (twin chỉ hiển thị tư thế nhận từ runtime).
// FK lấy từ `@faibotic/kinematics` (cùng mã F012). Lưới `so101.glb` lấy từ packages/sim/assets qua alias `sim-assets/` của Vite; nguồn và license: NOTICE.
import { fk, BODIES } from '@faibotic/kinematics';
import {
  BoxGeometry,
  Color,
  DirectionalLight,
  GridHelper,
  HemisphereLight,
  Mesh,
  MeshStandardMaterial,
  PCFShadowMap,
  PerspectiveCamera,
  PlaneGeometry,
  Scene,
  WebGLRenderer,
  type Material,
  type Object3D,
} from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { MeshoptDecoder } from 'three/examples/jsm/libs/meshopt_decoder.module.js';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import glbUrl from 'sim-assets/so101.glb?url';

const COLORS = {
  print: '#e6ebf1',
  servo: '#1b2230',
  table: '#2a4a73',
  tableEdge: '#16304f',
};

/** Góc nhìn dọc (độ) khi khung từ 4:3 trở lên. */
const FOV = 38;

/** Điều khiển cảnh đã gắn. */
export interface TwinHandle {
  /** Đặt tư thế: 6 góc khớp (radian của mô hình) theo thứ tự `SO101_MOTORS`. */
  setPose(q: readonly number[]): void;
  dispose(): void;
}

export async function mountTwin(
  stage: HTMLElement,
  opts: { readonly onLost?: () => void } = {},
): Promise<TwinHandle> {
  const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
  // Tải mô hình trước khi tạo WebGL context: lỗi mạng thì không để lại context thừa.
  const loader = new GLTFLoader();
  loader.setMeshoptDecoder(MeshoptDecoder);
  const gltf = await loader.loadAsync(glbUrl);

  const renderer = new WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
  renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = PCFShadowMap;
  renderer.shadowMap.autoUpdate = false;
  const canvas = renderer.domElement;
  canvas.setAttribute('aria-hidden', 'true');
  canvas.className = 'twin-canvas';
  stage.prepend(canvas);
  const ac = new AbortController();
  canvas.addEventListener(
    'webglcontextlost',
    (e) => {
      e.preventDefault();
      opts.onLost?.();
    },
    { signal: ac.signal },
  );

  const sceneBg = getComputedStyle(stage).getPropertyValue('--scene-bg').trim() || '#1e3a5f';
  const scene = new Scene();
  scene.background = new Color(sceneBg);
  const hemi = new HemisphereLight('#ffffff', sceneBg, 1.6);
  hemi.position.set(0, 0, 1);
  const sun = new DirectionalLight('#ffffff', 2.2);
  sun.position.set(0.45, -0.35, 0.9);
  sun.target.position.set(0.18, 0, 0);
  sun.castShadow = true;
  sun.shadow.mapSize.set(1024, 1024);
  Object.assign(sun.shadow.camera, {
    left: -0.4,
    right: 0.4,
    top: 0.4,
    bottom: -0.4,
    near: 0.1,
    far: 2,
  });
  sun.shadow.bias = -0.0005;
  scene.add(hemi, sun, sun.target);

  // Bàn và lưới 5 cm.
  const table = new Mesh(
    new PlaneGeometry(0.8, 0.8),
    new MeshStandardMaterial({ color: COLORS.table, roughness: 0.9 }),
  );
  table.position.set(0.2, 0, 0);
  table.receiveShadow = true;
  const edge = new Mesh(
    new BoxGeometry(0.8, 0.8, 0.02),
    new MeshStandardMaterial({ color: COLORS.tableEdge, roughness: 1 }),
  );
  edge.position.set(0.2, 0, -0.0101);
  const grid = new GridHelper(0.8, 16, '#7db4e8', '#7db4e8');
  grid.rotation.x = Math.PI / 2;
  grid.position.set(0.2, 0, 0.0004);
  const gridMat = grid.material as Material;
  gridMat.transparent = true;
  gridMat.opacity = 0.18;
  scene.add(table, edge, grid);

  // Robot.
  const printMat = new MeshStandardMaterial({ color: COLORS.print, roughness: 0.55, metalness: 0 });
  const servoMat = new MeshStandardMaterial({
    color: COLORS.servo,
    roughness: 0.45,
    metalness: 0.1,
  });
  const bodyNodes: (Object3D | undefined)[] = BODIES.map((b) => gltf.scene.getObjectByName(b.name));
  gltf.scene.traverse((ob) => {
    const m = ob as Mesh;
    if (!m.isMesh) return;
    const old = m.material as Material;
    m.material = old.name === 'servo' ? servoMat : printMat;
    old.dispose();
    m.castShadow = m.receiveShadow = true;
  });
  scene.add(gltf.scene);

  const cam = new PerspectiveCamera(FOV, 1, 0.01, 10);
  cam.up.set(0, 0, 1);
  cam.position.set(0.64, -0.44, 0.42);
  const controls = new OrbitControls(cam, canvas);
  controls.target.set(0.15, 0.0, 0.1);
  controls.enablePan = false;
  controls.enableZoom = false;
  controls.minPolarAngle = 0.15;
  controls.maxPolarAngle = 1.42;
  controls.enableDamping = !reduced;
  controls.dampingFactor = 0.12;
  controls.update();

  let W = 1;
  let H = 1;
  let dirty = true;
  const resize = () => {
    const r = stage.getBoundingClientRect();
    W = Math.max(1, Math.round(r.width));
    H = Math.max(1, Math.round(r.height));
    renderer.setSize(W, H, false);
    cam.aspect = W / H;
    // Khung hẹp hơn 4:3 (cột twin cao ở 1280 px, màn dọc): giữ bề ngang nhìn thấy như ở 4:3 để tay máy
    // không bị cắt mất phần trên khi nâng vai.
    cam.fov =
      cam.aspect >= 4 / 3
        ? FOV
        : (2 * Math.atan((Math.tan((FOV * Math.PI) / 360) * (4 / 3)) / cam.aspect) * 180) / Math.PI;
    cam.updateProjectionMatrix();
    dirty = true;
  };
  const ro = new ResizeObserver(resize);
  ro.observe(stage);
  resize();
  controls.addEventListener('change', () => (dirty = true));

  let q: readonly number[] = [0, 0, 0, 0, 0, 0];
  const sync = () => {
    fk(q).forEach((p, i) => {
      const n = bodyNodes[i];
      if (!n) return;
      n.position.set(p.p[0], p.p[1], p.p[2]);
      n.quaternion.set(p.q[1], p.q[2], p.q[3], p.q[0]);
    });
  };

  // Vẽ theo nhu cầu: chỉ khi tư thế hoặc góc nhìn đổi; dừng khi tab ẩn hoặc cảnh ra khỏi màn hình.
  let raf = 0;
  let visible = true;
  const loop = () => {
    raf = requestAnimationFrame(loop);
    if (controls.update()) dirty = true;
    if (!dirty) return;
    dirty = false;
    sync();
    renderer.shadowMap.needsUpdate = true;
    renderer.render(scene, cam);
    stage.dataset['twinReady'] = 'true';
  };
  const toggle = () => {
    const run = visible && !document.hidden;
    if (run && !raf) raf = requestAnimationFrame(loop);
    else if (!run && raf) {
      cancelAnimationFrame(raf);
      raf = 0;
    }
  };
  const io = new IntersectionObserver(([e]) => {
    visible = e?.isIntersecting ?? true;
    toggle();
  });
  io.observe(stage);
  document.addEventListener('visibilitychange', toggle, { signal: ac.signal });
  raf = requestAnimationFrame(loop);

  return {
    setPose(next) {
      q = next;
      dirty = true;
    },
    dispose() {
      cancelAnimationFrame(raf);
      raf = 0;
      ac.abort();
      io.disconnect();
      ro.disconnect();
      controls.dispose();
      const mats = new Set<Material>();
      scene.traverse((ob) => {
        const m = ob as Mesh;
        if (m.geometry) m.geometry.dispose();
        const mm = m.material as Material | Material[] | undefined;
        if (mm) (Array.isArray(mm) ? mm : [mm]).forEach((x) => mats.add(x));
      });
      mats.forEach((m) => m.dispose());
      printMat.dispose();
      servoMat.dispose();
      sun.shadow.map?.depthTexture?.dispose(); // three không tự giải phóng depthTexture của shadow map
      sun.dispose();
      hemi.dispose();
      renderer.renderLists.dispose();
      renderer.dispose();
      renderer.forceContextLoss();
      canvas.remove();
    },
  };
}
