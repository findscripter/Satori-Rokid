"""Package the frozen Jev/DP background-update replay for a static subdirectory.

No model API, credentials, or local HTTP server are needed by the exported site.
Only the two background-update conditions are copied. Source logs stay untouched.
"""
from __future__ import annotations

import argparse
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
import hashlib
import importlib.util
import json
from pathlib import Path
import re
import shutil
import sys
from urllib.parse import urlparse

CONDITIONS = {"jev-updated", "dp-updated"}
SEQUENCES = ("sequence-01", "sequence-02")
FOUR_K = "https://github.com/findscripter/Satori-Rokid/releases/download/recheck-4k-2026-11-23"
PREVIEW = "https://github.com/findscripter/Satori-Rokid/releases/download/background-updates-2026-12-05"
PRIVATE = re.compile(r"apikey_[A-Za-z0-9_-]{16,}|sk-[A-Za-z0-9_-]{16,}|(?<![A-Za-z0-9])[A-Za-z]:[\\/]|(?:127\.0\.0\.1|localhost)(?::\d+)?|10\.201\.31\.12|key_store|backup_key_store", re.I)


def sha(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def read_json(path: Path):
    return json.loads(path.read_text(encoding="utf-8-sig"))


def encode(value) -> bytes:
    return json.dumps(value, ensure_ascii=False, separators=(",", ":")).encode("utf-8")


def public_values(value):
    if isinstance(value, dict):
        return {key: public_values(item) for key, item in value.items()}
    if isinstance(value, list):
        return [public_values(item) for item in value]
    if isinstance(value, str):
        if PRIVATE.search(value):
            raise ValueError("Private material found in an export value")
        if value.startswith("/review/"):
            return value[1:]
    return value


def public_index(index, descriptors, tracks):
    result = public_values(index)
    result["tracks"] = descriptors
    result["title"] = "Satori 后台更新实验回放"
    # These overview sections were removed from the current UI. Per-event reviews remain.
    result.pop("quality", None)
    result.pop("opportunity", None)
    stats = [track["stats"] for track in tracks]
    result["totals"] = {
        "samples": sum(s["sample_count"] for s in stats),
        "requests": sum(s["watcher"]["requests"] for s in stats),
        "reminders": sum(s["decisions"]["remind"] for s in stats),
        "guide_success": sum(s["guide"]["success"] for s in stats),
        "guide_errors": sum(s["guide"]["errors"] for s in stats),
        "complete": sum(s["complete"] for s in stats),
    }
    reviews = [o["review"]["id"] for t in tracks for o in t["observations"] if o.get("review")]
    result["reviewStatus"] = {"status": "complete", "evaluated": len(reviews), "blindItems": len(set(reviews))}
    for video in result["videos"]:
        video["src4k"] = FOUR_K + "/" + video["id"] + "-4k.mp4"
        video["src"] = PREVIEW + "/" + video["id"] + ".mp4"
    result["notes"] = [
        "仅展示Jev／DP后台更新条件，共4条完整轨道；固定指导实验保存在原始研究记录中。",
        "同一初始指导，后台GPT‑6.2 Astra，发送档位low；1Hz采样，每次看最近四帧。",
        "这是冻结日志的模拟交付回放，没有眼镜实际TTS或真人收益测量。",
    ]
    return result


def collect_frames(tracks):
    required = {seq: {} for seq in SEQUENCES}
    for track in tracks:
        frames = required[track["video"]]
        for item, field in [(o, "tick") for o in track["observations"]] + [(u, "inputAt") for u in track["updates"]]:
            tick = int(item[field])
            if tick != item[field] or tick < 0:
                raise ValueError("Invalid frame timestamp")
            digest = item.get("inputHash")
            old = frames.get(tick)
            if old and digest and old != digest:
                raise ValueError("Different images at the same video timestamp")
            frames[tick] = digest or old
    if any(not digest for frames in required.values() for digest in frames.values()):
        raise ValueError("Every exported image must have a recorded input hash")
    return required


def render_sequence(sequence, expected, video_dir, destination, renderer):
    folder = destination / "frame" / sequence
    folder.mkdir(parents=True, exist_ok=True)
    verified = []
    for sheet in renderer.iter_sheets(video_dir / (sequence + ".mp4"), 0, max(expected)):
        if sheet.tick_s not in expected:
            continue
        if sheet.sha256 != expected[sheet.tick_s]:
            raise ValueError(f"Input image mismatch: {sequence}/{sheet.tick_s}")
        file = folder / (str(sheet.tick_s) + ".jpg")
        file.write_bytes(sheet.jpeg)
        verified.append(sheet.tick_s)
    if set(verified) != set(expected):
        raise ValueError("Source video ended before all referenced frames were exported")
    return {"sequence": sequence, "frames": len(verified), "all_input_hashes_match": True}


def validate_site(destination, index, tracks):
    if len(tracks) != 4 or {t["condition"] for t in tracks} != CONDITIONS:
        raise ValueError("Expected exactly four background-update tracks")
    if index["totals"]["complete"] != 4:
        raise ValueError("Refusing to publish incomplete tracks")
    for desc in index["tracks"]:
        if not (destination / desc["file"]).is_file():
            raise ValueError("Missing track resource")
    for track in tracks:
        for item, field in [(o, "tick") for o in track["observations"]] + [(u, "inputAt") for u in track["updates"]]:
            if not (destination / "frame" / track["video"] / (str(int(item[field])) + ".jpg")).is_file():
                raise ValueError("Missing static model input image")
        for observation in track["observations"]:
            if observation.get("review") and not (destination / observation["review"]["image"]).is_file():
                raise ValueError("Missing static review image")
    for video in index["videos"]:
        for field in ("src", "src4k"):
            if urlparse(video[field]).netloc != "github.com":
                raise ValueError("Unexpected video asset host")
    sizes = [p.stat().st_size for p in destination.rglob("*") if p.is_file()]
    if max(sizes) >= 100 * 1024 * 1024 or sum(sizes) >= 1024 * 1024 * 1024:
        raise ValueError("Static site exceeds the selected Git / Pages size limits")
    return {"static_files": len(sizes), "total_bytes": sum(sizes), "largest_file_bytes": max(sizes)}


def export(source, video_dir, renderer_path, license_path, destination):
    source, video_dir = source.resolve(), video_dir.resolve()
    destination = destination.resolve()
    if destination.exists():
        raise ValueError("Use a new empty staging directory; existing exports are never erased")
    original = read_json(source / "data/index.json")
    descriptors = [public_values(d) for d in original["tracks"] if d["condition"] in CONDITIONS]
    tracks = [public_values(read_json(source / d["file"])) for d in descriptors]
    required = collect_frames(tracks)
    index = public_index(original, descriptors, tracks)
    destination.mkdir(parents=True)
    (destination / "data").mkdir()
    for name in ("index.html", "style.css", "app.js"):
        content = (source / name).read_text(encoding="utf-8")
        if name == "app.js":
            # Root-relative on-demand routes are unavailable under a GitHub Pages project subpath.
            content = content.replace('src="/frame/', 'src="frame/')
            if 'src="/frame/' in content or '"/review/' in content:
                raise ValueError("Unconverted local asset route")
        if PRIVATE.search(content):
            raise ValueError("Private material found in viewer source")
        (destination / name).write_bytes(content.encode("utf-8"))
    review_ids = set()
    for desc, track in zip(descriptors, tracks):
        content = encode(track)
        (destination / desc["file"]).write_bytes(content)
        desc["exportHash"] = sha(content)
        for observation in track["observations"]:
            if observation.get("review"):
                review_ids.add(observation["review"]["id"])
    (destination / "data/index.json").write_bytes(encode(index))
    (destination / "review").mkdir()
    for ident in sorted(review_ids):
        if not re.fullmatch(r"F\d{4,6}", ident):
            raise ValueError("Unexpected review image identifier")
        shutil.copyfile(source.parent / "blind/images" / (ident + ".jpg"), destination / "review" / (ident + ".jpg"))
    shutil.copyfile(license_path, destination / "LICENSE-CaptainCook4D.txt")
    notice = """CaptainCook4D media in the Satori-Rokid background-update replay

Original dataset: CaptainCook4D: A Dataset for Understanding Errors in Procedural Activities.
Rohith Peddi et al., NeurIPS 2024. Copyright 2023 The University of Texas at Dallas.
License: Apache License, Version 2.0. See LICENSE-CaptainCook4D.txt.
Original project and license: https://captaincook4d.github.io/captain-cook/

Changes for this replay (2026-12-05):
- sequence-01 is derived from Scrambled Eggs / GoPro recording 16_40;
  sequence-02 is derived from recording 16_3.
- The 4K videos reuse the existing H.264, audio-free derivatives published in
  the recheck-4k-2026-11-23 GitHub Release. Frame order and timing are preserved.
- The quick-preview videos are the existing 640x360 model-input derivatives,
  without audio, published separately as background-updates-2026-12-05 assets.
- frame/ contains exact four-frame JPEG inputs reconstructed with the frozen
  1 Hz renderer and verified against every recorded input-image SHA-256.
- review/ contains the three-frame images shown to the anonymous AI reviewers.
- The web interface, model decisions, prompts, and AI assessments are generated
  by this Satori experiment, not annotations endorsed by the dataset authors.
- Only the Jev/DP background-update conditions are presented. This prerecorded
  replay measures simulated delivery, not actual glasses speech or human benefit.

4K files: https://github.com/findscripter/Satori-Rokid/releases/tag/recheck-4k-2026-11-23
Preview files: https://github.com/findscripter/Satori-Rokid/releases/tag/background-updates-2026-12-05
"""
    (destination / "MEDIA-NOTICE.txt").write_bytes(notice.encode("utf-8"))
    spec = importlib.util.spec_from_file_location("frozen_background_frames", renderer_path)
    renderer = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = renderer
    spec.loader.exec_module(renderer)
    with ThreadPoolExecutor(max_workers=2) as pool:
        futures = [pool.submit(render_sequence, seq, required[seq], video_dir, destination, renderer) for seq in SEQUENCES]
        frame_checks = [future.result() for future in futures]
    checks = validate_site(destination, index, tracks)
    files = [{"path": p.relative_to(destination).as_posix(), "bytes": p.stat().st_size, "sha256": sha(p.read_bytes())}
             for p in sorted(destination.rglob("*")) if p.is_file()]
    manifest = {
        "built_utc": datetime.now(timezone.utc).isoformat(), "conditions": sorted(CONDITIONS),
        "totals": index["totals"], "frames": frame_checks, "review_images": len(review_ids),
        "renderer_sha256": sha(renderer_path.read_bytes()), "exporter_sha256": sha(Path(__file__).read_bytes()),
        "source_index_sha256": sha((source / "data/index.json").read_bytes()),
        "size_check": checks, "files": files,
        "external_videos": [{"sequence": v["id"], "4k": v["src4k"], "preview": v["src"]} for v in index["videos"]],
    }
    (destination / "manifest.json").write_bytes(encode(manifest))
    print(json.dumps({**checks, "frame_checks": frame_checks, "review_images": len(review_ids), "totals": index["totals"]}, ensure_ascii=False))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source-page", type=Path, required=True)
    parser.add_argument("--video-input", type=Path, required=True)
    parser.add_argument("--renderer", type=Path, required=True)
    parser.add_argument("--license", type=Path, required=True)
    parser.add_argument("--out", type=Path, required=True)
    args = parser.parse_args()
    export(args.source_page, args.video_input, args.renderer, args.license, args.out)
