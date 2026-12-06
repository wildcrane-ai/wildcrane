#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.10"
# dependencies = ["pillow>=10.0.0", "numpy>=1.24.0"]
# ///
"""Codex V2 desktop pet packager, per-scene animated preview exporter,
multi-target bundler (Codex V2, ChatGPT, OpenPets/compatible shells,
Shimeji-ee, TexturePacker, WebP/GIF clips), validator, and local installer.
"""

from __future__ import annotations

import argparse
import io
import json
import math
import os
import re
import sys
import tempfile
import zipfile
from pathlib import Path
from typing import Iterable

import numpy as np
from PIL import Image, ImageOps

CELL_W = 192
CELL_H = 208
COLS = 8
ROWS = 11
ATLAS_W = CELL_W * COLS  # 1536
ATLAS_H = CELL_H * ROWS  # 2288
MAX_BYTES = 20 * 1024 * 1024
NEUTRAL_COL = 6

# (row_index, state_name, frame_count, frame_durations_ms)
V2_ROWS: list[tuple[int, str, int, list[int]]] = [
    (0, "idle", 6, [280, 110, 110, 140, 140, 320]),
    (1, "running-right", 8, [120, 120, 120, 120, 120, 120, 120, 220]),
    (2, "running-left", 8, [120, 120, 120, 120, 120, 120, 120, 220]),
    (3, "waving", 4, [140, 140, 140, 280]),
    (4, "jumping", 5, [140, 140, 140, 140, 280]),
    (5, "failed", 8, [140, 140, 140, 140, 140, 140, 140, 240]),
    (6, "waiting", 6, [150, 150, 150, 150, 150, 260]),
    (7, "running", 6, [120, 120, 120, 120, 120, 220]),
    (8, "review", 6, [150, 150, 150, 150, 150, 280]),
    (9, "look-a", 8, [140] * 8),
    (10, "look-b", 8, [140] * 8),
]

SCENES: list[tuple[str, list[tuple[int, int]], list[int]]] = [
    ("idle", [(c, 0) for c in range(6)], [280, 110, 110, 140, 140, 320]),
    ("running", [(c, 7) for c in range(6)], [120, 120, 120, 120, 120, 220]),
    ("waiting", [(c, 6) for c in range(6)], [150, 150, 150, 150, 150, 260]),
    ("review", [(c, 8) for c in range(6)], [150, 150, 150, 150, 150, 280]),
    ("failed", [(c, 5) for c in range(8)], [140, 140, 140, 140, 140, 140, 140, 240]),
    ("waving", [(c, 3) for c in range(4)], [140, 140, 140, 280]),
    ("jumping", [(c, 4) for c in range(5)], [140, 140, 140, 140, 280]),
    ("running-right", [(c, 1) for c in range(8)], [120, 120, 120, 120, 120, 120, 120, 220]),
    ("running-left", [(c, 2) for c in range(8)], [120, 120, 120, 120, 120, 120, 120, 220]),
    (
        "look-directions",
        [(c, 9) for c in range(8)] + [(c, 10) for c in range(8)],
        [140] * 16,
    ),
]

# Default Shimeji-ee action slots, in shime1.png–shime46.png order.
SHIMEJI_POSES = [
    ("idle", 0), ("running-left", 0), ("running-left", 4),
    ("jumping", 3), ("failed", 1), ("failed", 2),
    ("failed", 3), ("failed", 4), ("failed", 5), ("failed", 6),
    ("idle", 3), ("running-left", 1), ("running-left", 3), ("running-left", 5),
    ("look-b", 4), ("look-b", 2), ("look-b", 0),
    ("jumping", 3), ("failed", 7), ("running-left", 2), ("running-left", 6),
    ("jumping", 2),
    ("running-left", 1), ("running-left", 3), ("running-left", 5),
    ("look-a", 0), ("look-a", 2), ("look-a", 4), ("look-a", 6),
    ("idle", 2), ("idle", 3), ("idle", 4), ("idle", 5),
    ("running-left", 0), ("running-left", 2), ("running-left", 4), ("waving", 2),
    ("waiting", 1), ("waiting", 2), ("waiting", 3), ("waiting", 4),
    ("jumping", 0), ("jumping", 1), ("jumping", 2), ("jumping", 3), ("jumping", 4),
]

ROW_BY_STATE = {name: (row, count) for row, name, count, _ in V2_ROWS}
ID_RE = re.compile(r"^[a-z0-9]+(?:-[a-z0-9]+)*$")


def build_codex_tp_json(sheet_filename: str) -> dict:
    frames: dict[str, dict] = {}
    animations: dict[str, list[str]] = {}
    for key, coords, _ in SCENES:
        names: list[str] = []
        for idx, (col, row) in enumerate(coords):
            fname = f"{key}_{idx:02d}.png"
            frames[fname] = {
                "frame": {"x": col * CELL_W, "y": row * CELL_H, "w": CELL_W, "h": CELL_H},
                "rotated": False,
                "trimmed": False,
                "spriteSourceSize": {"x": 0, "y": 0, "w": CELL_W, "h": CELL_H},
                "sourceSize": {"w": CELL_W, "h": CELL_H},
            }
            names.append(fname)
        animations[key] = names
    return {
        "frames": frames,
        "animations": animations,
        "meta": {
            "app": "https://www.codeandweb.com/texturepacker",
            "version": "1.0",
            "image": sheet_filename,
            "format": "RGBA8888",
            "size": {"w": ATLAS_W, "h": ATLAS_H},
            "scale": "1",
        },
    }


def slice_cells(atlas: Image.Image, coords: list[tuple[int, int]]) -> list[Image.Image]:
    return [
        atlas.crop((col * CELL_W, row * CELL_H, (col + 1) * CELL_W, (row + 1) * CELL_H)).convert("RGBA")
        for col, row in coords
    ]


def save_webp_clip(
    frames: list[Image.Image],
    durations: list[int],
    out_path: Path,
    canvas_size: tuple[int, int] | None = None,
    pixel_art: bool = False,
) -> None:
    prepared: list[Image.Image] = []
    for im in frames:
        if canvas_size:
            cw, ch = canvas_size
            if pixel_art:
                resized = im
            else:
                scale = min((cw * 0.88) / im.width, (ch * 0.90) / im.height)
                size = tuple(max(1, round(length * scale)) for length in im.size)
                resized = im.resize(size, Image.Resampling.LANCZOS)
            canvas = Image.new("RGBA", (cw, ch), (0, 0, 0, 0))
            canvas.alpha_composite(resized, ((cw - resized.width) // 2, (ch - resized.height) // 2))
            prepared.append(canvas)
        else:
            prepared.append(im)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    prepared[0].save(
        out_path,
        format="WEBP",
        save_all=True,
        append_images=prepared[1:],
        duration=durations,
        loop=0,
        lossless=True,
        quality=95,
        method=4,
        background=(0, 0, 0, 0),
    )


def save_gif_bytes(frames: list[Image.Image], durations: list[int]) -> bytes:
    gif_frames = []
    for f in frames:
        alpha = f.getchannel("A")
        pal = f.convert("RGB").convert("P", palette=Image.Palette.ADAPTIVE, colors=255)
        mask = Image.eval(alpha, lambda a: 255 if a <= 128 else 0)
        pal.paste(255, mask)
        gif_frames.append(pal)
    buf = io.BytesIO()
    gif_frames[0].save(
        buf,
        format="GIF",
        save_all=True,
        append_images=gif_frames[1:],
        duration=durations,
        loop=0,
        transparency=255,
        disposal=2,
        optimize=False,
    )
    return buf.getvalue()


def fit_shimeji_pixel(content: Image.Image, scale: int, max_height: int) -> Image.Image:
    logical = content.resize(tuple(length // scale for length in content.size), Image.Resampling.NEAREST)
    limits = (128, max_height)
    factor = min(limit // length for length, limit in zip(logical.size, limits))
    if factor:
        return logical.resize(tuple(length * factor for length in logical.size), Image.Resampling.NEAREST)
    divisor = max(math.ceil(length / limit) for length, limit in zip(logical.size, limits))
    x = min(divisor // 2, logical.width - 1)
    y = min(divisor // 2, logical.height - 1)
    return Image.fromarray(np.asarray(logical)[y::divisor, x::divisor])


def shimeji_frame(atlas: Image.Image, slot: int, state: str, col: int, pixel_scale: int | None = None) -> Image.Image:
    row, _ = ROW_BY_STATE[state]
    frame = slice_cells(atlas, [(col, row)])[0]
    content = frame.crop(frame.getchannel("A").getbbox())
    canvas = Image.new("RGBA", (128, 128))
    anchor_x = 96 if 38 <= slot <= 41 else 64
    floor = 112 if 30 <= slot <= 33 else 128
    flipped = 23 <= slot <= 25
    height = 80 if flipped else floor
    if pixel_scale:
        content = fit_shimeji_pixel(content, pixel_scale, height)
    else:
        size = tuple(max(1, round(length * 120 / CELL_H)) for length in content.size)
        content = content.resize(size, Image.Resampling.LANCZOS)
        content.thumbnail((128, height), Image.Resampling.LANCZOS)
    if flipped:
        content = ImageOps.flip(content)
    y = 48 if flipped else floor - content.height
    x = min(anchor_x - content.width // 2, 128 - content.width)
    canvas.alpha_composite(content, (x, y))
    return canvas


def save_outputs(
    atlas: Image.Image,
    pet_id: str,
    display_name: str,
    description: str,
    out_dir: Path,
    pixel_scale: int | None = None,
) -> dict:
    if not ID_RE.fullmatch(pet_id):
        raise SystemExit(f"Invalid pet id '{pet_id}': must be lowercase kebab-case ASCII.")
    errors, _ = validate_atlas(atlas)
    if errors:
        raise SystemExit("\n".join(errors))
    if pixel_scale:
        for state, coords, _ in SCENES:
            for index, frame in enumerate(slice_cells(atlas, coords)):
                bbox = frame.getchannel("A").getbbox()
                content = frame.crop(bbox)
                logical_size = tuple(length // pixel_scale for length in content.size)
                if not all(logical_size) or any(length % pixel_scale for length in content.size):
                    raise SystemExit(f"{state} frame {index} is out of alignment for --pixel-scale {pixel_scale}")
                restored = content.resize(logical_size, Image.Resampling.NEAREST).resize(content.size, Image.Resampling.NEAREST)
                if not np.array_equal(np.asarray(restored), np.asarray(content)):
                    raise SystemExit(f"{state} frame {index} is out of alignment for --pixel-scale {pixel_scale}")
    out_dir.mkdir(parents=True, exist_ok=True)

    # 1. Master Codex V2 transparent WebP + PNG (for ChatGPT / multi-target)
    v2_webp = out_dir / "spritesheet.webp"
    atlas.save(v2_webp, format="WEBP", lossless=True, quality=100, method=6)
    if v2_webp.stat().st_size >= MAX_BYTES:
        atlas.save(v2_webp, format="WEBP", lossless=False, quality=92, method=6)

    v2_png_buf = io.BytesIO()
    atlas.save(v2_png_buf, format="PNG", optimize=True)
    v2_png_bytes = v2_png_buf.getvalue()

    manifest = {
        "id": pet_id,
        "displayName": display_name,
        "description": description,
        "spriteVersionNumber": 2,
        "spritesheetPath": "spritesheet.webp",
    }
    pet_json_path = out_dir / "pet.json"
    pet_json_path.write_text(json.dumps(manifest, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")

    # 2. Codex V2 ZIP (Codex Desktop, OpenPets, Clawd on Desk, AgentPets)
    codex_zip = out_dir / f"{pet_id}-codex.zip"
    with zipfile.ZipFile(codex_zip, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.write(pet_json_path, arcname=f"{pet_id}/pet.json")
        zf.write(v2_webp, arcname=f"{pet_id}/spritesheet.webp")

    # 3. Per-scene transparent WebP preview tiles.
    scenes_dir = out_dir / "scenes"
    scenes_dir.mkdir(parents=True, exist_ok=True)
    scene_files: list[str] = []
    raw_scene_clips: dict[str, tuple[list[Image.Image], list[int]]] = {}
    for key, coords, durs in SCENES:
        frames = slice_cells(atlas, coords)
        raw_scene_clips[key] = (frames, durs)
        tile_path = scenes_dir / f"{key}.webp"
        save_webp_clip(frames, durs, tile_path, canvas_size=(320, CELL_H if pixel_scale else 200), pixel_art=bool(pixel_scale))
        scene_files.append(str(tile_path))

    # 4. Multi-target extension pack (ChatGPT, Shimeji-ee, TexturePacker, WebP+GIF clips)
    tp_json_text = json.dumps(build_codex_tp_json("spritesheet.webp"), indent=2) + "\n"
    multi_zip = out_dir / f"{pet_id}-multi-target.zip"
    with zipfile.ZipFile(multi_zip, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.write(v2_webp, arcname=f"{pet_id}-multi-target/chatgpt/spritesheet.webp")
        zf.writestr(f"{pet_id}-multi-target/chatgpt/spritesheet.png", v2_png_bytes)
        zf.writestr(f"{pet_id}-multi-target/texturepacker/pet.json", tp_json_text)
        zf.write(v2_webp, arcname=f"{pet_id}-multi-target/texturepacker/spritesheet.webp")
        for slot, (state, col) in enumerate(SHIMEJI_POSES, start=1):
            buf = io.BytesIO()
            shimeji_frame(atlas, slot, state, col, pixel_scale).save(buf, format="PNG")
            zf.writestr(f"{pet_id}-multi-target/shimeji/img/{pet_id}/shime{slot}.png", buf.getvalue())
        for key, (frames, durs) in raw_scene_clips.items():
            wbuf = io.BytesIO()
            frames[0].save(
                wbuf,
                format="WEBP",
                save_all=True,
                append_images=frames[1:],
                duration=durs,
                loop=0,
                lossless=True,
                quality=95,
                method=4,
                background=(0, 0, 0, 0),
            )
            zf.writestr(f"{pet_id}-multi-target/animated/{key}.webp", wbuf.getvalue())
            zf.writestr(f"{pet_id}-multi-target/animated/{key}.gif", save_gif_bytes(frames, durs))

    return {
        "id": pet_id,
        "codexZip": str(codex_zip),
        "multiTargetZip": str(multi_zip),
        "scenes": scene_files,
        "spritesheet": str(v2_webp),
    }


def cmd_build(args: argparse.Namespace) -> None:
    actions_dir = Path(args.actions_dir)
    atlas = Image.new("RGBA", (ATLAS_W, ATLAS_H), (0, 0, 0, 0))
    for row, state, expected, _ in V2_ROWS:
        d = actions_dir / state
        if not d.is_dir():
            raise SystemExit(f"Missing action directory: {d}")
        files = sorted(d.glob("*.png"))
        if len(files) != expected:
            raise SystemExit(f"Action '{state}' expects {expected} PNG frames, found {len(files)} in {d}")
        for col, fp in enumerate(files):
            im = Image.open(fp).convert("RGBA")
            if im.size != (CELL_W, CELL_H):
                raise SystemExit(f"Frame {fp} has size {im.size}, expected {(CELL_W, CELL_H)}")
            atlas.paste(im, (col * CELL_W, row * CELL_H))

    atlas.paste(slice_cells(atlas, [(0, 0)])[0], (NEUTRAL_COL * CELL_W, 0))
    result = save_outputs(
        atlas,
        pet_id=args.id,
        display_name=args.display_name,
        description=args.description,
        out_dir=Path(args.out_dir),
        pixel_scale=args.pixel_scale,
    )
    print(json.dumps(result, indent=2, ensure_ascii=False))


def cmd_revise_action(args: argparse.Namespace) -> None:
    if args.action not in ROW_BY_STATE:
        raise SystemExit(f"Unknown action '{args.action}'. Valid: {', '.join(ROW_BY_STATE)}")
    row, expected = ROW_BY_STATE[args.action]
    atlas = Image.open(args.base_atlas).convert("RGBA")
    if atlas.size != (ATLAS_W, ATLAS_H):
        raise SystemExit(f"Base atlas has size {atlas.size}, expected {(ATLAS_W, ATLAS_H)}")

    frame_dir = Path(args.frames_dir)
    files = sorted(frame_dir.glob("*.png"))
    if len(files) != expected:
        raise SystemExit(f"Action '{args.action}' expects {expected} PNG frames, found {len(files)} in {frame_dir}")

    for col, fp in enumerate(files):
        im = Image.open(fp).convert("RGBA")
        if im.size != (CELL_W, CELL_H):
            raise SystemExit(f"Frame {fp} has size {im.size}, expected {(CELL_W, CELL_H)}")
        atlas.paste(im, (col * CELL_W, row * CELL_H))
    if args.action == "idle":
        atlas.paste(slice_cells(atlas, [(0, 0)])[0], (NEUTRAL_COL * CELL_W, 0))

    result = save_outputs(
        atlas,
        pet_id=args.id,
        display_name=args.display_name,
        description=args.description,
        out_dir=Path(args.out_dir),
        pixel_scale=args.pixel_scale,
    )
    print(json.dumps(result, indent=2, ensure_ascii=False))


def validate_folder(pet_dir: Path) -> tuple[bool, list[str], dict]:
    errors: list[str] = []
    manifest_path = pet_dir / "pet.json"
    if not manifest_path.is_file():
        return False, [f"Missing pet.json in {pet_dir}"], {}

    try:
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        return False, [f"Invalid pet.json: {exc}"], {}
    if not isinstance(manifest, dict):
        return False, ["pet.json must contain an object"], {}
    for key in ("displayName", "description"):
        value = manifest.get(key)
        if not isinstance(value, str) or not value.strip():
            errors.append(f"pet.json '{key}' must be a nonempty string")

    pet_id = manifest.get("id")
    if not isinstance(pet_id, str) or not ID_RE.fullmatch(pet_id):
        errors.append(f"pet.json 'id' must be kebab-case ASCII, got {pet_id!r}")
    elif pet_dir.name != pet_id:
        errors.append(f"Directory name '{pet_dir.name}' does not match pet.json id '{pet_id}'")

    version = manifest.get("spriteVersionNumber")
    if type(version) is not int or version != 2:
        errors.append(f"spriteVersionNumber must be 2, got {version!r}")

    if manifest.get("spritesheetPath") != "spritesheet.webp":
        errors.append("spritesheetPath must be 'spritesheet.webp'")
        return False, errors, {"manifest": manifest}
    sheet_path = pet_dir / "spritesheet.webp"
    if not sheet_path.is_file():
        errors.append(f"Spritesheet not found at {sheet_path}")
        return False, errors, {"manifest": manifest}

    byte_size = sheet_path.stat().st_size
    if byte_size >= MAX_BYTES:
        errors.append(f"Spritesheet exceeds 20 MiB ({byte_size} bytes)")

    try:
        with Image.open(sheet_path) as img:
            if img.format != "WEBP" or getattr(img, "is_animated", False):
                errors.append("Spritesheet must be a static WebP")
            atlas_errors, layout = validate_atlas(img)
            errors.extend(atlas_errors)
    except (OSError, ValueError) as exc:
        return False, errors + [f"Invalid spritesheet: {exc}"], {}

    summary = {
        "id": pet_id,
        "displayName": manifest.get("displayName"),
        "spriteVersionNumber": manifest.get("spriteVersionNumber"),
        "bytes": byte_size,
        **layout,
    }
    return len(errors) == 0, errors, summary


def validate_atlas(img: Image.Image) -> tuple[list[str], dict]:
    if img.size != (ATLAS_W, ATLAS_H):
        return [f"Spritesheet dimensions {img.size} != expected {(ATLAS_W, ATLAS_H)}"], {}
    if "A" not in img.getbands():
        return ["Spritesheet lacks an alpha channel"], {}

    errors: list[str] = []
    alpha = np.asarray(img.getchannel("A"))
    corners = {
        "tl": int(alpha[0, 0]),
        "tr": int(alpha[0, -1]),
        "bl": int(alpha[-1, 0]),
        "br": int(alpha[-1, -1]),
    }
    if any(v != 0 for v in corners.values()):
        errors.append(f"Atlas corners must have alpha=0, got {corners}")

    active_checked = 0
    unused_checked = 0
    for row, state, count, _ in V2_ROWS:
        for col in range(COLS):
            y0, y1 = row * CELL_H, (row + 1) * CELL_H
            x0, x1 = col * CELL_W, (col + 1) * CELL_W
            cell_alpha = alpha[y0:y1, x0:x1]
            if col < count or (row == 0 and col == NEUTRAL_COL):
                active_checked += 1
                visible = int(np.sum(cell_alpha > 16))
                if visible < 64:
                    errors.append(f"Active cell ({state} row={row} col={col}) appears empty ({visible} opaque px)")
                if (
                    int(cell_alpha[0, :].max()) > 128
                    or int(cell_alpha[-1, :].max()) > 128
                    or int(cell_alpha[:, 0].max()) > 128
                    or int(cell_alpha[:, -1].max()) > 128
                ):
                    errors.append(f"Active cell ({state} row={row} col={col}) touches a cell edge")
            else:
                unused_checked += 1
                max_a = int(cell_alpha.max())
                if max_a != 0:
                    errors.append(f"Unused cell ({state} row={row} col={col}) not transparent (max alpha={max_a})")

    return errors, {
        "dimensions": [ATLAS_W, ATLAS_H],
        "cornersAlpha": corners,
        "activeCells": active_checked,
        "unusedCells": unused_checked,
    }


def unpack_package(source: Path, staging: Path) -> Path:
    with zipfile.ZipFile(source) as archive:
        manifests = [name for name in archive.namelist() if name.endswith("/pet.json")]
        pet_ids = [name.removesuffix("/pet.json") for name in manifests]
        if len(pet_ids) != 1 or not ID_RE.fullmatch(pet_ids[0]):
            raise ValueError("ZIP must contain one top-level pet folder with pet.json")
        pet_id = pet_ids[0]
        members = set(archive.namelist())
        dest = staging / pet_id
        dest.mkdir()
        for filename, max_bytes in (("pet.json", 64 * 1024), ("spritesheet.webp", MAX_BYTES - 1)):
            name = f"{pet_id}/{filename}"
            if name not in members:
                raise ValueError(f"ZIP is missing {name}")
            with archive.open(name) as entry:
                data = entry.read(max_bytes + 1)
            if len(data) > max_bytes:
                raise ValueError(f"ZIP member {name} exceeds {max_bytes} bytes")
            (dest / filename).write_bytes(data)
    return dest


def cmd_validate(args: argparse.Namespace) -> None:
    target = Path(args.target)
    if target.is_file() and target.suffix.lower() == ".zip":
        with tempfile.TemporaryDirectory() as tmp:
            try:
                ok, errors, summary = validate_folder(unpack_package(target, Path(tmp)))
            except (OSError, ValueError, zipfile.BadZipFile) as exc:
                ok, errors, summary = False, [str(exc)], {}
    elif target.is_dir():
        ok, errors, summary = validate_folder(target)
    else:
        print(json.dumps({"ok": False, "errors": [f"Target not found: {target}"]}, indent=2))
        sys.exit(1)

    print(json.dumps({"ok": ok, "summary": summary, "errors": errors}, indent=2, ensure_ascii=False))
    if not ok:
        sys.exit(1)


def cmd_install_local(args: argparse.Namespace) -> None:
    zip_path = Path(args.zip)
    codex_home = Path(os.environ.get("CODEX_HOME", str(Path.home() / ".codex")))
    pets_dir = codex_home / "pets"
    pets_dir.mkdir(parents=True, exist_ok=True)

    with tempfile.TemporaryDirectory(prefix=".pet-install-", dir=pets_dir) as tmp:
        staging = Path(tmp)
        try:
            src = unpack_package(zip_path, staging)
        except (OSError, ValueError, zipfile.BadZipFile) as exc:
            raise SystemExit(str(exc)) from exc
        ok, errors, summary = validate_folder(src)
        if not ok:
            raise SystemExit("\n".join(errors))
        dest = pets_dir / src.name
        backup = staging / ".previous"
        if dest.exists() or dest.is_symlink():
            dest.rename(backup)
        try:
            src.rename(dest)
        except OSError:
            if backup.exists() or backup.is_symlink():
                backup.rename(dest)
            raise

    print(json.dumps({"installed": str(dest), "ok": True, "summary": summary}, indent=2, ensure_ascii=False))


def main(argv: Iterable[str] | None = None) -> None:
    p = argparse.ArgumentParser(description="Codex V2 desktop pet packager, scene clip exporter, and validator.")
    sub = p.add_subparsers(dest="cmd", required=True)

    p_build = sub.add_parser("build", help="Assemble all 11 V2 rows into scene clips and target ZIPs.")
    p_build.add_argument("--actions-dir", required=True)
    p_build.add_argument("--id", required=True)
    p_build.add_argument("--display-name", required=True)
    p_build.add_argument("--description", required=True)
    p_build.add_argument("--out-dir", required=True)
    p_build.add_argument("--pixel-scale", type=int, help="Integer logical-to-cell scale for pixel frames.")
    p_build.set_defaults(func=cmd_build)

    p_rev = sub.add_parser("revise-action", help="Replace one action row in an existing 8x11 atlas and rebuild outputs.")
    p_rev.add_argument("--base-atlas", required=True)
    p_rev.add_argument("--action", required=True)
    p_rev.add_argument("--frames-dir", required=True)
    p_rev.add_argument("--id", required=True)
    p_rev.add_argument("--display-name", required=True)
    p_rev.add_argument("--description", required=True)
    p_rev.add_argument("--out-dir", required=True)
    p_rev.add_argument("--pixel-scale", type=int, help="Integer logical-to-cell scale for pixel frames.")
    p_rev.set_defaults(func=cmd_revise_action)

    p_val = sub.add_parser("validate", help="Validate a Codex V2 ZIP or unpacked pet directory.")
    p_val.add_argument("target")
    p_val.set_defaults(func=cmd_validate)

    p_inst = sub.add_parser("install-local", help="Install a validated Codex V2 ZIP into ~/.codex/pets/.")
    p_inst.add_argument("zip")
    p_inst.set_defaults(func=cmd_install_local)

    args = p.parse_args(list(argv) if argv is not None else None)
    if getattr(args, "pixel_scale", None) is not None and not 1 <= args.pixel_scale <= min(CELL_W, CELL_H):
        p.error("--pixel-scale must be a positive integer that fits the cell")
    args.func(args)


if __name__ == "__main__":
    main()
