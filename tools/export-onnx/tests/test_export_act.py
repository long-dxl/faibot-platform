# SPDX-License-Identifier: Apache-2.0
"""T5.3: `tools/export-onnx` trên dataset tổng hợp (WP-309).

Dựng như trong job: dataset tổng hợp nhỏ → `lerobot-train` ACT 2 bước trên CPU (backbone không tải trọng số
ImageNet) → một lệnh `export_act.py`. Đòi: trên 100 quan sát của dataset, action ONNX fp32 lệch ≤ 1e-4 so với
LeRobot; file kèm thông số chuẩn hoá, chữ ký, phiên bản LeRobot, mã commit công cụ và độ lệch; lệch vượt
ngưỡng thì dừng và không ghi model.
"""

from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
from pathlib import Path

import numpy as np
import onnx
import pytest
import torch

import export_act

HERE = Path(__file__).resolve().parent.parent
CORE = HERE.parent.parent
SYNTH = CORE / "tools" / "compat" / "synth" / "build.sh"
REPO_ID = "faibotic/synth-so101-tabletop-v1"
EPISODES = int(os.environ.get("EXPORT_TEST_EPISODES", "3"))


@pytest.fixture(scope="module")
def dataset(tmp_path_factory: pytest.TempPathFactory) -> Path:
    out = tmp_path_factory.mktemp("synth")
    env = {**os.environ, "COMPAT_PYTHON": sys.executable}
    subprocess.run(["sh", str(SYNTH), str(out), str(EPISODES), "1"], check=True, env=env)
    return out / "dataset"


@pytest.fixture(scope="module")
def checkpoint(dataset: Path, tmp_path_factory: pytest.TempPathFactory) -> Path:
    """Checkpoint đúng bố cục `lerobot-train` 0.6.1 (2 bước, CPU)."""
    out = tmp_path_factory.mktemp("train") / "run"
    cmd = [
        sys.executable,
        "-m",
        "lerobot.scripts.lerobot_train",
        f"--dataset.repo_id={REPO_ID}",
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
    ckpt = out / "checkpoints" / "last" / "pretrained_model"
    assert (ckpt / "config.json").is_file(), sorted(p.name for p in (out / "checkpoints").iterdir())
    return ckpt


@pytest.fixture(scope="module")
def exported(checkpoint: Path, dataset: Path, tmp_path_factory: pytest.TempPathFactory) -> Path:
    """Một lệnh như trong job."""
    out = tmp_path_factory.mktemp("onnx")
    cmd = [
        sys.executable,
        str(HERE / "export_act.py"),
        "--checkpoint",
        str(checkpoint),
        "--dataset-repo-id",
        REPO_ID,
        "--dataset-root",
        str(dataset),
        "--out",
        str(out),
        "--tool-commit",
        "test-commit",
    ]
    r = subprocess.run(cmd, capture_output=True, text=True)
    print(r.stdout, r.stderr)
    assert r.returncode == 0, r.stderr
    return out


def test_t5_3_lech_trong_nguong(exported: Path) -> None:
    rep = json.loads((exported / "export-report.json").read_text(encoding="utf-8"))
    c = rep["check"]
    print("T5.3", json.dumps(c), rep["file_bytes"], "byte", rep["seconds"], "s")
    assert c["passed"] is True
    assert c["n"] == 100
    assert c["max_abs_diff"] <= 1e-4
    assert c["tol"] == 1e-4
    assert rep["lerobot"] == "0.6.1"


def test_t5_3_metadata_va_chu_ky(exported: Path, checkpoint: Path) -> None:
    m = onnx.load(str(exported / "model.onnx"), load_external_data=False)
    props = {p.key: p.value for p in m.metadata_props}
    assert props["faibotic.format"] == "faibotic-act-onnx@1"
    assert props["faibotic.lerobot_version"] == "0.6.1"
    assert props["faibotic.exporter_commit"] == "test-commit"
    assert len(props["faibotic.exporter_sha256"]) == 64
    check = json.loads(props["faibotic.check"])
    assert check["passed"] is True
    assert check["max_abs_diff"] <= 1e-4

    spec = json.loads((exported / "model.policy.json").read_text(encoding="utf-8"))
    assert json.loads(props["faibotic.policy_spec"]) == spec
    joints = ["shoulder_pan", "shoulder_lift", "elbow_flex", "wrist_flex", "wrist_roll", "gripper"]
    assert spec["stateNames"] == [f"{j}.pos" for j in joints]
    assert spec["actionNames"] == spec["stateNames"]
    assert spec["cameras"] == [{"name": "top", "width": 96, "height": 96}]
    assert spec["chunkSize"] == 100
    assert spec["nActionSteps"] == 100
    assert spec["fps"] == 30
    assert spec["needsTask"] is False

    names = sorted(i.name for i in m.graph.input)
    assert names == ["observation.images.top", "observation.state"]
    assert [o.name for o in m.graph.output] == ["action"]
    dims = [d.dim_value for d in m.graph.output[0].type.tensor_type.shape.dim]
    assert dims == [1, 100, 6]
    big = [n.name for n in m.graph.node if n.op_type == "Concat" and len(n.input) > 16]
    assert big == [], "Concat quá nhiều input, EP WebGPU không chạy được"


def test_t5_3_kem_thong_so_chuan_hoa(exported: Path, checkpoint: Path) -> None:
    from safetensors.torch import load_file

    m = onnx.load(str(exported / "model.onnx"), load_external_data=False)
    props = {p.key: p.value for p in m.metadata_props}
    norm = json.loads(props["faibotic.normalization"])
    assert norm["input"]["norm_map"]["STATE"] == "MEAN_STD"
    assert norm["output"]["norm_map"]["ACTION"] == "MEAN_STD"
    (pre_file,) = checkpoint.glob("policy_preprocessor_step_*_normalizer_processor.safetensors")
    stats = load_file(str(pre_file))
    for key in ("observation.state", "observation.images.top"):
        for s in ("mean", "std"):
            want = stats[f"{key}.{s}"].float().flatten().numpy()
            got = np.asarray(norm["input"]["stats"][key][s], dtype=np.float32)
            np.testing.assert_allclose(got, want, rtol=0, atol=0)
    want = stats["action.std"].float().numpy()
    np.testing.assert_allclose(np.asarray(norm["output"]["stats"]["action"]["std"], np.float32), want)


def test_t5_3_lech_vuot_nguong_thi_dung(checkpoint: Path, dataset: Path, tmp_path: Path) -> None:
    out = tmp_path / "bad"
    args = argparse.Namespace(
        checkpoint=checkpoint,
        dataset_repo_id=REPO_ID,
        dataset_root=dataset,
        out=out,
        n=5,
        tol=1e-4,
        tool_commit="test",
    )
    with pytest.raises(export_act.ExportError) as e:
        export_act.run(args, perturb=1e-3)
    assert e.value.code == export_act.EXIT_DIFF
    assert not (out / "model.onnx").exists()
    assert not (out / "model.policy.json").exists()
    rep = json.loads((out / "export-report.json").read_text(encoding="utf-8"))
    assert rep["check"]["passed"] is False
    assert rep["check"]["max_abs_diff"] > 1e-4


def test_tu_choi_policy_khong_phai_act(tmp_path: Path) -> None:
    (tmp_path / "config.json").write_text(json.dumps({"type": "diffusion"}), encoding="utf-8")
    with pytest.raises(export_act.ExportError) as e:
        export_act.load_checkpoint(tmp_path)
    assert e.value.code == export_act.EXIT_UNSUPPORTED


def test_ten_dac_trung() -> None:
    assert export_act.feature_names({"names": ["a", "b"]}) == ["a", "b"]
    assert export_act.feature_names({"names": {"motors": ["a"]}}) == ["a"]
    with pytest.raises(export_act.ExportError):
        export_act.feature_names({"names": None})


def test_do_thi_viet_lai_khop_act_forward(checkpoint: Path) -> None:
    """Bản viết lại cho cùng kết quả với `ACT.forward` gốc trên cùng tensor đã chuẩn hoá (eval)."""
    ld = export_act.load_checkpoint(checkpoint)
    g = torch.Generator().manual_seed(3)
    state = torch.randn(1, 6, generator=g)
    img = torch.rand(1, 3, 96, 96, generator=g)
    with torch.no_grad():
        want = ld.policy.model({"observation.state": state, "observation.images": [img]})[0]
        got = export_act.act_eval_forward(ld.policy.model, state, [img])
    torch.testing.assert_close(got, want, rtol=0, atol=1e-5)


WEB_CLI = CORE / "packages" / "policy" / "test" / "t51-cli.ts"


def test_t5_1_runtime_web_khop_lerobot(
    exported: Path, checkpoint: Path, dataset: Path, tmp_path: Path
) -> None:
    """T5.1 (phần độ lệch, CPU): cùng chuỗi quan sát ghi sẵn, runtime web và LeRobot cho action lệch <= 1e-4.

    Runtime web là `OnnxPolicyRuntime` của Studio (ảnh RGB8 HWC → float32 CHW /255, ORT Web EP wasm trong
    Node). Đối chứng là đường LeRobot mà rollout dùng: `predict_action_chunk` cùng pre/post processor (cụm
    đầy đủ; `select_action` chỉ lấy dần từ cụm này). Ảnh lượng tử hoá về uint8 trước cho cả hai bên, như
    khung camera thật. Phần thời gian WebGPU đo trên Mac.
    """
    ld = export_act.load_checkpoint(checkpoint)
    obs, _ = export_act.sample_observations(REPO_ID, dataset, ld.image_keys, 100)
    spec = json.loads((exported / "model.policy.json").read_text(encoding="utf-8"))
    n = len(obs)
    assert n == 100
    (tmp_path / "state.f32").write_bytes(
        np.stack([o["observation.state"].numpy() for o in obs]).astype("<f4").tobytes()
    )
    q_obs = [{"observation.state": o["observation.state"]} for o in obs]
    cams = []
    for cam in spec["cameras"]:
        key = f"observation.images.{cam['name']}"
        u8 = [(o[key].clamp(0, 1) * 255).round().to(torch.uint8) for o in obs]  # CHW
        for qo, img in zip(q_obs, u8, strict=True):
            qo[key] = img.float() / 255
        hwc = np.stack([img.permute(1, 2, 0).contiguous().numpy() for img in u8])
        assert hwc.shape[1:] == (cam["height"], cam["width"], 3)
        (tmp_path / f"{cam['name']}.u8").write_bytes(hwc.tobytes())
        cams.append({"name": cam["name"], "file": f"{cam['name']}.u8"})
    (tmp_path / "case.json").write_text(json.dumps({"n": n, "stateFile": "state.f32", "cameras": cams}))

    ref = np.concatenate(export_act.reference_actions(ld, q_obs), axis=0)  # n x chunk x A
    r = subprocess.run(["node", str(WEB_CLI), str(exported), str(tmp_path)], capture_output=True, text=True)
    assert r.returncode == 0, r.stderr
    res = json.loads((tmp_path / "web-result.json").read_text(encoding="utf-8"))
    web = np.frombuffer((tmp_path / "web-actions.f32").read_bytes(), dtype="<f4")
    web = web.reshape(n, res["steps"], res["actionDim"])
    assert web.shape == ref.shape
    diff = float(np.max(np.abs(web.astype(np.float64) - ref.astype(np.float64))))
    print("T5.1", json.dumps({"n": n, "max_abs_diff": diff, "ep": res["ep"], "p95Ms_wasm": res["p95Ms"]}))
    assert diff <= export_act.TOL
