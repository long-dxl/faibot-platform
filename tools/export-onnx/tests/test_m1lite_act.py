# SPDX-License-Identifier: Apache-2.0
"""ML.12: ACT cho M1 bản gọn (12 chiều `tram_ban`, 16 chiều `di_dong`, 3 camera) xuất ONNX trong ngưỡng.

Dataset tổng hợp nhỏ ghi bằng `LeRobotDataset` 0.6.1 (tên và thứ tự feature theo docs/M1-LITE-lerobot.md
mục 1.2, 1.3) → `lerobot-train` ACT 2 bước CPU → `export_act.py`. Cổng: ngưỡng fp32 hiện có (lệch ≤ 1e-4
trên 100 quan sát, cả ORT CPU lẫn runtime web EP wasm). fp16 chỉ đo, so ngưỡng tạm 1e-2 (không dùng
fp16, ADR 0008 mục 12). Thời gian một bước ghi vào `ml12-<mode>.json` trong thư mục `ML12_OUT` nếu có;
WebGPU đo trên Mac.
"""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import time
from pathlib import Path
from typing import Any

import numpy as np
import onnx
import onnxruntime as ort
import pytest
import torch

import export_act

HERE = Path(__file__).resolve().parent.parent
CORE = HERE.parent.parent
WEB_CLI = CORE / "packages" / "policy" / "test" / "t51-cli.ts"

SIDES = ("left", "right")
JOINTS = ("shoulder_pan", "shoulder_lift", "elbow_flex", "wrist_flex", "wrist_roll", "gripper")
ARM = [f"arm_{s}_{j}.pos" for s in SIDES for j in JOINTS]
MODES: dict[str, dict[str, Any]] = {
    "tram_ban": {"names": ARM, "robot_type": "faibot_m1_lite_tram_ban"},
    "di_dong": {
        "names": [*ARM, "x.vel", "y.vel", "theta.vel", "lift_axis.height_mm"],
        "robot_type": "faibot_m1_lite",
    },
}
CAMERAS = ("forward", "wrist_left", "wrist_right")
H, W = 96, 128
FPS = 30
FP16_TOL = 1e-2  # ngưỡng tạm của T5.0, chỉ ghi số


def write_dataset(root: Path, mode: str, episodes: int = 3, frames: int = 40) -> str:
    """Dataset v3 tổng hợp: quỹ đạo sin mượt, ảnh màu đổi theo khớp (đủ để train 2 bước và so lệch)."""
    from lerobot.datasets.lerobot_dataset import LeRobotDataset

    names = MODES[mode]["names"]
    n = len(names)
    feats: dict[str, dict[str, Any]] = {
        "observation.state": {"dtype": "float32", "shape": (n,), "names": names},
        "action": {"dtype": "float32", "shape": (n,), "names": names},
    }
    for cam in CAMERAS:
        feats[f"observation.images.{cam}"] = {
            "dtype": "video",
            "shape": (H, W, 3),
            "names": ["height", "width", "channels"],
        }
    repo_id = f"faibotic/synth-m1lite-{mode}"
    ds = LeRobotDataset.create(
        repo_id,
        fps=FPS,
        features=feats,
        root=root,
        robot_type=MODES[mode]["robot_type"],
        use_videos=True,
        image_writer_threads=0,
    )
    rng = np.random.default_rng(7)
    yy, xx = np.mgrid[0:H, 0:W].astype(np.float32)
    for ep in range(episodes):
        phase = rng.uniform(0, 2 * np.pi, n)
        for t in range(frames):
            s = (20 * np.sin(2 * np.pi * t / frames + phase)).astype(np.float32)
            frame: dict[str, Any] = {
                "observation.state": s,
                "action": (s + 2.0).astype(np.float32),
                "task": "Gắp khối đặt vào ô",
            }
            for k, cam in enumerate(CAMERAS):
                v = 0.5 + 0.4 * np.sin(xx / 17 + yy / 23 + s[k] / 10 + ep)
                img = np.stack([v, np.roll(v, k + 1, axis=1), 1 - v], axis=-1)
                frame[f"observation.images.{cam}"] = (img * 255).astype(np.uint8)
            ds.add_frame(frame)
        ds.save_episode(parallel_encoding=False)
    ds.finalize()
    return repo_id


def train(dataset: Path, repo_id: str, out: Path) -> Path:
    cmd = [
        sys.executable,
        "-m",
        "lerobot.scripts.lerobot_train",
        f"--dataset.repo_id={repo_id}",
        f"--dataset.root={dataset}",
        "--policy.type=act",
        "--policy.device=cpu",
        "--policy.push_to_hub=false",
        "--policy.pretrained_backbone_weights=null",
        "--steps=2",
        "--batch_size=2",
        "--save_freq=2",
        "--log_freq=1",
        "--num_workers=0",
        "--wandb.enable=false",
        f"--output_dir={out}",
    ]
    subprocess.run(cmd, check=True)
    return out / "checkpoints" / "last" / "pretrained_model"


@pytest.fixture(scope="module", params=list(MODES))
def case(request: pytest.FixtureRequest, tmp_path_factory: pytest.TempPathFactory) -> dict[str, Any]:
    mode: str = request.param
    base = tmp_path_factory.mktemp(f"m1lite-{mode}")
    ds = base / "dataset"
    repo_id = write_dataset(ds, mode)
    ckpt = train(ds, repo_id, base / "run")
    out = base / "onnx"
    cmd = [
        sys.executable,
        str(HERE / "export_act.py"),
        "--checkpoint",
        str(ckpt),
        "--dataset-repo-id",
        repo_id,
        "--dataset-root",
        str(ds),
        "--out",
        str(out),
        "--tool-commit",
        "test-commit",
    ]
    r = subprocess.run(cmd, capture_output=True, text=True)
    print(r.stdout, r.stderr)
    assert r.returncode == 0, r.stderr
    return {"mode": mode, "dataset": ds, "repo_id": repo_id, "ckpt": ckpt, "out": out, "measure": {}}


def record(case: dict[str, Any], key: str, value: Any) -> None:
    case["measure"][key] = value
    dest = os.environ.get("ML12_OUT")
    if dest:
        Path(dest).mkdir(parents=True, exist_ok=True)
        p = Path(dest) / f"ml12-{case['mode']}.json"
        p.write_text(json.dumps(case["measure"], indent=1), encoding="utf-8")


def test_ml12_chu_ky_va_lech_fp32(case: dict[str, Any]) -> None:
    names = MODES[case["mode"]]["names"]
    rep = json.loads((case["out"] / "export-report.json").read_text(encoding="utf-8"))
    c = rep["check"]
    print("ML.12", case["mode"], json.dumps(c))
    assert c["passed"] is True
    assert c["n"] == 100
    assert c["max_abs_diff"] <= export_act.TOL == 1e-4
    record(case, "fp32_ort_cpu_max_abs_diff", c["max_abs_diff"])
    record(case, "onnx_bytes", rep["file_bytes"])

    spec = json.loads((case["out"] / "model.policy.json").read_text(encoding="utf-8"))
    assert spec["stateNames"] == names
    assert spec["actionNames"] == names
    assert spec["cameras"] == [{"name": c, "width": W, "height": H} for c in CAMERAS]
    m = onnx.load(str(case["out"] / "model.onnx"), load_external_data=False)
    ins = {i.name: [d.dim_value for d in i.type.tensor_type.shape.dim] for i in m.graph.input}
    assert ins == {
        "observation.state": [1, len(names)],
        **{f"observation.images.{c}": [1, 3, H, W] for c in CAMERAS},
    }
    assert [d.dim_value for d in m.graph.output[0].type.tensor_type.shape.dim] == [1, 100, len(names)]


def _obs(case: dict[str, Any], n: int) -> tuple[Any, list[dict[str, torch.Tensor]]]:
    ld = export_act.load_checkpoint(case["ckpt"])
    obs, _ = export_act.sample_observations(case["repo_id"], case["dataset"], ld.image_keys, n)
    return ld, obs


def test_ml12_thoi_gian_mot_buoc_ort_cpu(case: dict[str, Any]) -> None:
    _ld, obs = _obs(case, 12)
    sess = ort.InferenceSession(str(case["out"] / "model.onnx"), providers=["CPUExecutionProvider"])
    feeds = [{k: v.unsqueeze(0).numpy() for k, v in o.items()} for o in obs]
    sess.run(None, feeds[0])
    ms = []
    for f in feeds[1:]:
        t = time.perf_counter()
        sess.run(None, f)
        ms.append((time.perf_counter() - t) * 1000)
    res = {"p50": float(np.percentile(ms, 50)), "p95": float(np.percentile(ms, 95)), "threads": "mặc định"}
    print("ML.12 ORT CPU", case["mode"], json.dumps(res))
    record(case, "step_ms_ort_cpu", res)


def test_ml12_runtime_web_wasm(case: dict[str, Any], tmp_path: Path) -> None:
    """Đường Studio (`OnnxPolicyRuntime`, ORT Web EP wasm trong Node) lệch ≤ 1e-4 so với LeRobot, như T5.1."""
    if shutil.which("node") is None:
        pytest.skip("không có node")
    ld, obs = _obs(case, 20)
    spec = json.loads((case["out"] / "model.policy.json").read_text(encoding="utf-8"))
    n = len(obs)
    (tmp_path / "state.f32").write_bytes(
        np.stack([o["observation.state"].numpy() for o in obs]).astype("<f4").tobytes()
    )
    q_obs = [{"observation.state": o["observation.state"]} for o in obs]
    cams = []
    for cam in spec["cameras"]:
        key = f"observation.images.{cam['name']}"
        u8 = [(o[key].clamp(0, 1) * 255).round().to(torch.uint8) for o in obs]
        for qo, img in zip(q_obs, u8, strict=True):
            qo[key] = img.float() / 255
        hwc = np.stack([img.permute(1, 2, 0).contiguous().numpy() for img in u8])
        (tmp_path / f"{cam['name']}.u8").write_bytes(hwc.tobytes())
        cams.append({"name": cam["name"], "file": f"{cam['name']}.u8"})
    (tmp_path / "case.json").write_text(json.dumps({"n": n, "stateFile": "state.f32", "cameras": cams}))
    ref = np.concatenate(export_act.reference_actions(ld, q_obs), axis=0)
    r = subprocess.run(
        ["node", str(WEB_CLI), str(case["out"]), str(tmp_path)], capture_output=True, text=True
    )
    assert r.returncode == 0, r.stderr
    res = json.loads((tmp_path / "web-result.json").read_text(encoding="utf-8"))
    web = np.frombuffer((tmp_path / "web-actions.f32").read_bytes(), dtype="<f4")
    web = web.reshape(n, res["steps"], res["actionDim"])
    diff = float(np.max(np.abs(web.astype(np.float64) - ref.astype(np.float64))))
    print("ML.12 web wasm", case["mode"], json.dumps({"n": n, "max_abs_diff": diff, "p95Ms": res["p95Ms"]}))
    record(case, "fp32_web_wasm", {"n": n, "max_abs_diff": diff, "p95_ms": res["p95Ms"]})
    assert diff <= export_act.TOL


def test_ml12_fp16_chi_do(case: dict[str, Any]) -> None:
    """fp16 (giữ vào/ra float32, chặn Cast như T5.0): ghi số so ngưỡng tạm, không làm hỏng cổng."""
    try:
        from onnxconverter_common import float16
    except ImportError:
        pytest.skip("không có onnxconverter-common; fp16 chỉ là số đo")
    m32 = onnx.load(str(case["out"] / "model.onnx"))
    casts = [nd.name for nd in m32.graph.node if nd.op_type == "Cast"]
    m16 = float16.convert_float_to_float16(m32, keep_io_types=True, node_block_list=casts)
    s16 = ort.InferenceSession(m16.SerializeToString(), providers=["CPUExecutionProvider"])
    s32 = ort.InferenceSession(m32.SerializeToString(), providers=["CPUExecutionProvider"])
    _, obs = _obs(case, 20)
    diff = 0.0
    for o in obs:
        f = {k: v.unsqueeze(0).numpy() for k, v in o.items()}
        a, b = s32.run(None, f)[0], s16.run(None, f)[0]
        diff = max(diff, float(np.max(np.abs(a.astype(np.float64) - b.astype(np.float64)))))
    res = {"n": len(obs), "max_abs_diff_vs_fp32": diff, "tol_tam": FP16_TOL, "dat": diff <= FP16_TOL}
    print("ML.12 fp16", case["mode"], json.dumps(res))
    record(case, "fp16_ort_cpu", res)
