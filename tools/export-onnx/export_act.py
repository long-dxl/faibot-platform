# SPDX-License-Identifier: Apache-2.0
"""Xuất ACT (LeRobot 0.6.1) ra ONNX fp32 kèm chuẩn hoá, tự kiểm sai lệch (WP-502, T5.3).

Một lệnh, chạy được trong job train (C15) ngay sau `lerobot-train`:

    python tools/export-onnx/export_act.py \\
        --checkpoint outputs/train/<run>/checkpoints/last/pretrained_model \\
        --dataset-repo-id <namespace>/<dataset> [--dataset-root <thư mục>] \\
        --out <thư mục ra>

Đầu ra (chỉ ghi khi đạt):
- `model.onnx`: vào `observation.state` [1, S], `observation.images.<cam>` [1, 3, H, W] float32 trong [0, 1];
  ra `action` [1, chunk_size, A] đơn vị LeRobot. Chuẩn hoá và bỏ chuẩn hoá nằm trong đồ thị (chính các bước
  `NormalizerProcessorStep`/`UnnormalizerProcessorStep` của checkpoint). `metadata_props` ghi chữ ký, phiên
  bản LeRobot, mã commit công cụ, độ lệch đo được và thông số chuẩn hoá.
- `model.policy.json`: `PolicySpec` (C11) cho Studio.
- `export-report.json`: kết quả kiểm (ghi cả khi không đạt).

Kiểm: trên `--n` quan sát lấy đều từ dataset, so action của ONNX (ORT CPU) với đường LeRobot nguyên bản
(`make_pre_post_processors` → `ACTPolicy.predict_action_chunk` → postprocessor, CPU fp32). Lệch tuyệt đối lớn
nhất vượt `--tol` (mặc định 1e-4) thì dừng, mã thoát 3, không ghi `model.onnx`.

Đồ thị xuất viết lại đường suy luận của `ACT.forward` (eval, không VAE) để ghép token bằng `torch.cat`:
đồ thị gốc có nút Concat ~600 input mà EP WebGPU của ORT Web không chạy được (ADR 0008 mục 12). Toán và
trọng số giữ nguyên; bước kiểm trên là điều kiện để dùng bản viết lại.

Mã thoát: 0 đạt; 2 đầu vào không hỗ trợ; 3 lệch vượt ngưỡng.
Cần: lerobot==0.6.1, torch, và các bản ghim trong `requirements.txt` (onnx, onnxruntime).
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import shutil
import subprocess
import sys
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import numpy as np
import torch

LEROBOT_VERSION = "0.6.1"
OPSET = 17
TOL = 1e-4
STATE_KEY = "observation.state"
IMAGE_PREFIX = "observation.images."
ACTION_KEY = "action"
HERE = Path(__file__).resolve().parent

EXIT_UNSUPPORTED = 2
EXIT_DIFF = 3


class ExportError(Exception):
    """Lỗi có mã thoát."""

    def __init__(self, message: str, code: int) -> None:
        super().__init__(message)
        self.code = code


# ---------------------------------------------------------------------------------------------- đồ thị


def act_eval_forward(model: Any, state: torch.Tensor, images: list[torch.Tensor]) -> torch.Tensor:
    """Đường suy luận của `ACT.forward` (LeRobot 0.6.1, eval, không VAE), ghép token bằng `torch.cat`.

    Bản gốc: `encoder_in_tokens.extend(list(cam_features))` rồi `torch.stack`, thành Concat hàng trăm input.
    Ở đây ghép cả khối theo trục chuỗi; thứ tự token và phép tính như bản gốc.
    """
    cfg = model.config
    b = state.shape[0]
    latent = torch.zeros([b, cfg.latent_dim], dtype=torch.float32, device=state.device)
    tokens = [model.encoder_latent_input_proj(latent).unsqueeze(0)]
    pos = [model.encoder_1d_feature_pos_embed.weight.unsqueeze(1)]
    tokens.append(model.encoder_robot_state_input_proj(state).unsqueeze(0))
    for img in images:
        feats = model.backbone(img)["feature_map"]
        cam_pos = model.encoder_cam_feat_pos_embed(feats).to(dtype=feats.dtype)
        feats = model.encoder_img_feat_input_proj(feats)
        tokens.append(feats.flatten(2).permute(2, 0, 1))
        pos.append(cam_pos.flatten(2).permute(2, 0, 1))
    enc_in = torch.cat(tokens, dim=0)
    enc_pos = torch.cat(pos, dim=0)
    enc_out = model.encoder(enc_in, pos_embed=enc_pos)
    dec_in = torch.zeros((cfg.chunk_size, b, cfg.dim_model), dtype=enc_pos.dtype, device=enc_pos.device)
    dec_out = model.decoder(
        dec_in,
        enc_out,
        encoder_pos_embed=enc_pos,
        decoder_pos_embed=model.decoder_pos_embed.weight.unsqueeze(1),
    )
    return model.action_head(dec_out.transpose(0, 1))


class ExportedAct(torch.nn.Module):
    """ACT kèm chuẩn hoá của checkpoint; vào/ra theo chữ ký ONNX của Faibotic."""

    def __init__(self, policy: Any, normalizer: Any, unnormalizer: Any, image_keys: list[str]) -> None:
        super().__init__()
        self.model = policy.model
        self.normalizer = normalizer
        self.unnormalizer = unnormalizer
        self.image_keys = image_keys

    def forward(self, state: torch.Tensor, *images: torch.Tensor) -> torch.Tensor:
        obs = {STATE_KEY: state, **dict(zip(self.image_keys, images, strict=True))}
        # Chính hàm của NormalizerProcessorStep 0.6.1: MEAN_STD, MIN_MAX, QUANTILES… theo norm_map đã lưu.
        obs = self.normalizer._normalize_observation(obs, inverse=False)
        actions = act_eval_forward(self.model, obs[STATE_KEY], [obs[k] for k in self.image_keys])
        return self.unnormalizer._normalize_action(actions, inverse=True)


# ---------------------------------------------------------------------------------------------- nạp


@dataclass
class Loaded:
    policy: Any
    pre: Any
    post: Any
    normalizer: Any
    unnormalizer: Any
    image_keys: list[str]


def find_step(pipeline: Any, cls_name: str) -> Any:
    steps = [s for s in pipeline.steps if type(s).__name__ == cls_name]
    if len(steps) != 1:
        raise ExportError(f"cần đúng một {cls_name} trong pipeline, thấy {len(steps)}", EXIT_UNSUPPORTED)
    return steps[0]


def load_checkpoint(ckpt: Path) -> Loaded:
    from lerobot.policies.act.modeling_act import ACTPolicy
    from lerobot.policies.factory import make_pre_post_processors

    cfg_path = ckpt / "config.json"
    if not cfg_path.is_file():
        raise ExportError(f"không thấy {cfg_path}", EXIT_UNSUPPORTED)
    ptype = json.loads(cfg_path.read_text(encoding="utf-8")).get("type")
    if ptype != "act":
        raise ExportError(f"chỉ hỗ trợ policy act, checkpoint là {ptype}", EXIT_UNSUPPORTED)
    policy = ACTPolicy.from_pretrained(str(ckpt))
    policy.config.device = "cpu"
    policy.to("cpu").eval()
    cfg = policy.config
    if cfg.temporal_ensemble_coeff is not None:
        raise ExportError("temporal_ensemble_coeff chưa hỗ trợ (runtime thực thi cả cụm)", EXIT_UNSUPPORTED)
    if cfg.env_state_feature is not None:
        raise ExportError("observation.environment_state chưa hỗ trợ", EXIT_UNSUPPORTED)
    if cfg.robot_state_feature is None:
        raise ExportError("policy không dùng observation.state", EXIT_UNSUPPORTED)
    image_keys = list(cfg.image_features)
    if not image_keys or not all(k.startswith(IMAGE_PREFIX) for k in image_keys):
        raise ExportError(f"camera không hợp lệ: {image_keys}", EXIT_UNSUPPORTED)
    pre, post = make_pre_post_processors(
        cfg,
        pretrained_path=str(ckpt),
        preprocessor_overrides={"device_processor": {"device": "cpu"}},
        postprocessor_overrides={"device_processor": {"device": "cpu"}},
    )
    rename = [s for s in pre.steps if type(s).__name__ == "RenameObservationsProcessorStep"]
    if any(getattr(s, "rename_map", None) for s in rename):
        raise ExportError("checkpoint có rename_map; chưa hỗ trợ", EXIT_UNSUPPORTED)
    normalizer = find_step(pre, "NormalizerProcessorStep")
    unnormalizer = find_step(post, "UnnormalizerProcessorStep")
    return Loaded(policy, pre, post, normalizer, unnormalizer, image_keys)


def sample_observations(
    repo_id: str, root: Path | None, image_keys: list[str], n: int
) -> tuple[list[dict[str, torch.Tensor]], Any]:
    """`n` khung lấy đều trên cả dataset; ảnh float32 [0, 1] CHW như LeRobotDataset trả."""
    from lerobot.datasets.lerobot_dataset import LeRobotDataset

    ds = LeRobotDataset(repo_id, root=root)
    total = len(ds)
    if total == 0:
        raise ExportError("dataset rỗng", EXIT_UNSUPPORTED)
    idx = np.unique(np.linspace(0, total - 1, num=min(n, total)).round().astype(int))
    out = []
    for i in idx:
        item = ds[int(i)]
        missing = [k for k in (STATE_KEY, *image_keys) if k not in item]
        if missing:
            raise ExportError(f"dataset thiếu {missing}", EXIT_UNSUPPORTED)
        out.append({k: item[k].float() for k in (STATE_KEY, *image_keys)})
    return out, ds.meta


# ---------------------------------------------------------------------------------------------- metadata


def tool_commit(explicit: str | None) -> str:
    """Mã commit công cụ: tham số → biến môi trường → git → `unknown`."""
    if explicit:
        return explicit
    env = os.environ.get("FAIBOTIC_TOOL_COMMIT")
    if env:
        return env
    try:
        sha = subprocess.run(
            ["git", "-C", str(HERE), "rev-parse", "HEAD"], capture_output=True, text=True, check=True
        ).stdout.strip()
        dirty = subprocess.run(
            ["git", "-C", str(HERE), "status", "--porcelain", "--", "."], capture_output=True, text=True
        ).stdout.strip()
        return f"{sha}-dirty" if dirty else sha
    except (OSError, subprocess.CalledProcessError):
        return "unknown"


def file_sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def feature_names(feature: dict[str, Any]) -> list[str]:
    """Tên phần tử của một đặc trưng vector; `names` là list, hoặc dict một khoá (dataset cũ)."""
    names = feature.get("names")
    if isinstance(names, dict) and len(names) == 1:
        names = next(iter(names.values()))
    if not isinstance(names, list) or not all(isinstance(x, str) for x in names):
        raise ExportError(f"đặc trưng thiếu danh sách tên: {names!r}", EXIT_UNSUPPORTED)
    return list(names)


def policy_spec(cfg: Any, meta: Any, image_keys: list[str]) -> dict[str, Any]:
    """`PolicySpec` (C11) từ config checkpoint và meta dataset."""
    feats = meta.features
    state_names = feature_names(feats[STATE_KEY])
    action_names = feature_names(feats[ACTION_KEY])
    if len(state_names) != cfg.robot_state_feature.shape[0]:
        raise ExportError("số tên state khác chiều state của policy", EXIT_UNSUPPORTED)
    if len(action_names) != cfg.action_feature.shape[0]:
        raise ExportError("số tên action khác chiều action của policy", EXIT_UNSUPPORTED)
    cameras = []
    for k in image_keys:
        c, h, w = cfg.image_features[k].shape
        if c != 3:
            raise ExportError(f"{k}: cần 3 kênh, có {c}", EXIT_UNSUPPORTED)
        cameras.append({"name": k[len(IMAGE_PREFIX) :], "width": int(w), "height": int(h)})
    return {
        "policyType": "act",
        "stateNames": state_names,
        "actionNames": action_names,
        "cameras": cameras,
        "chunkSize": int(cfg.chunk_size),
        "nActionSteps": int(cfg.n_action_steps),
        "fps": int(meta.fps),
        "needsTask": False,
    }


def normalization_params(normalizer: Any, unnormalizer: Any) -> dict[str, Any]:
    """Thông số chuẩn hoá đã nhúng trong đồ thị, ghi lại dạng JSON để đọc mà không cần chạy model."""

    def dump(step: Any, keys: list[str]) -> dict[str, Any]:
        stats = {
            k: {name: t.detach().cpu().float().flatten().tolist() for name, t in st.items()}
            for k in keys
            if (st := step._tensor_stats.get(k)) is not None
        }
        return {
            "eps": step.eps,
            "norm_map": {ft.value: mode.value for ft, mode in step.norm_map.items()},
            "stats": stats,
        }

    obs_keys = [k for k, f in normalizer.features.items() if f.type.value != "ACTION"]
    return {"input": dump(normalizer, obs_keys), "output": dump(unnormalizer, [ACTION_KEY])}


# ---------------------------------------------------------------------------------------------- chạy


def reference_actions(ld: Loaded, obs: list[dict[str, torch.Tensor]]) -> list[np.ndarray]:
    """Đường LeRobot nguyên bản, CPU fp32."""
    out = []
    with torch.no_grad():
        for o in obs:
            batch = {**{k: v.clone() for k, v in o.items()}, "task": ""}
            a = ld.post(ld.policy.predict_action_chunk(ld.pre(batch)))
            out.append(a.detach().float().cpu().numpy().reshape(1, ld.policy.config.chunk_size, -1))
    return out


def onnx_actions(path: Path, obs: list[dict[str, torch.Tensor]], input_names: list[str]) -> list[np.ndarray]:
    import onnxruntime as ort

    so = ort.SessionOptions()
    so.intra_op_num_threads = max(1, min(4, os.cpu_count() or 1))
    sess = ort.InferenceSession(str(path), so, providers=["CPUExecutionProvider"])
    have = sorted(i.name for i in sess.get_inputs())
    if have != sorted(input_names):
        raise ExportError(f"tên input ONNX {have} khác {sorted(input_names)}", EXIT_UNSUPPORTED)
    res = []
    for o in obs:
        feeds = {k: o[k].unsqueeze(0).numpy().astype(np.float32) for k in input_names}
        (a,) = sess.run([ACTION_KEY], feeds)
        res.append(a)
    return res


def run(args: argparse.Namespace, *, perturb: float = 0.0) -> dict[str, Any]:
    """Xuất và kiểm; ném `ExportError` khi không đạt. `perturb` chỉ dùng trong test (cộng vào action)."""
    import lerobot
    import onnx

    if lerobot.__version__ != LEROBOT_VERSION:
        raise ExportError(f"cần lerobot {LEROBOT_VERSION}, có {lerobot.__version__}", EXIT_UNSUPPORTED)
    torch.manual_seed(0)
    t_start = time.perf_counter()
    out_dir: Path = args.out
    out_dir.mkdir(parents=True, exist_ok=True)
    work = out_dir / ".export-tmp"
    shutil.rmtree(work, ignore_errors=True)
    work.mkdir()
    for name in ("model.onnx", "model.policy.json"):
        (out_dir / name).unlink(missing_ok=True)

    ld = load_checkpoint(args.checkpoint)
    cfg = ld.policy.config
    obs, meta = sample_observations(args.dataset_repo_id, args.dataset_root, ld.image_keys, args.n)
    spec = policy_spec(cfg, meta, ld.image_keys)
    ref = reference_actions(ld, obs)

    input_names = [STATE_KEY, *ld.image_keys]
    wrapped = ExportedAct(ld.policy, ld.normalizer, ld.unnormalizer, ld.image_keys).eval()
    if perturb:
        inner = wrapped.unnormalizer

        class _Perturbed:
            def _normalize_action(self, a: torch.Tensor, inverse: bool) -> torch.Tensor:
                return inner._normalize_action(a, inverse=inverse) + perturb

        wrapped.unnormalizer = _Perturbed()
    example = tuple(obs[0][k].unsqueeze(0) for k in input_names)
    model_tmp = work / "model.onnx"
    with torch.no_grad():
        torch.onnx.export(
            wrapped,
            example,
            str(model_tmp),
            input_names=input_names,
            output_names=[ACTION_KEY],
            opset_version=OPSET,
            dynamo=False,
        )
    got = onnx_actions(model_tmp, obs, input_names)
    diffs = [float(np.abs(g - r).max()) for g, r in zip(got, ref, strict=True)]
    max_diff = max(diffs)
    passed = max_diff <= args.tol
    commit = tool_commit(args.tool_commit)
    check = {
        "n": len(obs),
        "source": f"dataset:{args.dataset_repo_id}",
        "max_abs_diff": max_diff,
        "p95_abs_diff": float(np.quantile(diffs, 0.95)),
        "tol": args.tol,
        "reference": "lerobot predict_action_chunk + pre/post processor, CPU fp32",
        "runtime": "onnxruntime CPU fp32",
        "passed": passed,
    }
    report: dict[str, Any] = {
        "checkpoint": str(args.checkpoint),
        "lerobot": lerobot.__version__,
        "torch": torch.__version__,
        "onnx": onnx.__version__,
        "opset": OPSET,
        "exporter_commit": commit,
        "exporter_sha256": file_sha256(Path(__file__)),
        "spec": spec,
        "check": check,
        "seconds": round(time.perf_counter() - t_start, 1),
    }
    (out_dir / "export-report.json").write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    if not passed:
        shutil.rmtree(work, ignore_errors=True)
        raise ExportError(f"lệch {max_diff:.3g} vượt ngưỡng {args.tol:g}; không ghi model.onnx", EXIT_DIFF)

    m = onnx.load(str(model_tmp))
    m.producer_name = "faibotic-export-onnx"
    m.producer_version = commit
    onnx.helper.set_model_props(
        m,
        {
            "faibotic.format": "faibotic-act-onnx@1",
            "faibotic.policy_spec": json.dumps(spec),
            "faibotic.lerobot_version": lerobot.__version__,
            "faibotic.torch_version": torch.__version__,
            "faibotic.exporter_commit": commit,
            "faibotic.exporter_sha256": report["exporter_sha256"],
            "faibotic.check": json.dumps(check),
            "faibotic.normalization": json.dumps(normalization_params(ld.normalizer, ld.unnormalizer)),
        },
    )
    onnx.save(m, str(model_tmp))
    (work / "model.policy.json").write_text(json.dumps(spec, indent=2) + "\n", encoding="utf-8")
    os.replace(work / "model.policy.json", out_dir / "model.policy.json")
    os.replace(model_tmp, out_dir / "model.onnx")
    shutil.rmtree(work, ignore_errors=True)
    report["file_bytes"] = (out_dir / "model.onnx").stat().st_size
    report["seconds"] = round(time.perf_counter() - t_start, 1)
    (out_dir / "export-report.json").write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    return report


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    ap = argparse.ArgumentParser(description="Xuất ACT ra ONNX fp32 và tự kiểm lệch so với LeRobot 0.6.1")
    ap.add_argument("--checkpoint", type=Path, required=True, help="thư mục pretrained_model")
    ap.add_argument("--dataset-repo-id", required=True, help="dataset đã train; lấy tên khớp, fps, quan sát")
    ap.add_argument("--dataset-root", type=Path, default=None, help="thư mục dataset (mặc định cache HF)")
    ap.add_argument("--out", type=Path, required=True)
    ap.add_argument("--n", type=int, default=100, help="số quan sát dùng để kiểm")
    ap.add_argument("--tol", type=float, default=TOL, help="ngưỡng lệch, không nới khi chưa sửa ADR 0008")
    ap.add_argument("--tool-commit", default=None, help="mã commit công cụ (mặc định: env hoặc git)")
    return ap.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    try:
        report = run(args)
    except ExportError as e:
        print(f"export-onnx: {e}", file=sys.stderr)
        return e.code
    c = report["check"]
    print(
        f"export-onnx: đạt, lệch tối đa {c['max_abs_diff']:.3g} trên {c['n']} quan sát, "
        f"{report['file_bytes']} byte → {args.out / 'model.onnx'}"
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
