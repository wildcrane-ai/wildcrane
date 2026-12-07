#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.10"
# dependencies = ["pillow>=10.0.0", "numpy>=1.24.0"]
# ///
"""Generic 2D sprite animation utility: background keying, strip extraction,
anchor-aligned framing, mirroring, grid assembly, and TexturePacker JSON export.
"""

from __future__ import annotations

import argparse
import io
import json
import math
import re
import shutil
import subprocess
import sys
from collections import deque
from pathlib import Path
from typing import Iterable

import numpy as np
from PIL import Image, ImageFilter

from pixel_frames import (
    fit_frame, fit_to_grid, integer, load_rgba, pixel_palette, read_ground, snap_palette, write_action,
)


def is_already_transparent(rgba: np.ndarray, corner_alpha_max: int = 16) -> bool:
    h, w, _ = rgba.shape
    corners = [rgba[0, 0, 3], rgba[0, w - 1, 3], rgba[h - 1, 0, 3], rgba[h - 1, w - 1, 3]]
    if max(int(c) for c in corners) > corner_alpha_max:
        return False
    transparent_ratio = float(np.mean(rgba[:, :, 3] <= corner_alpha_max))
    return transparent_ratio >= 0.15


def detect_bg_color(rgb: np.ndarray) -> np.ndarray:
    h, w, _ = rgb.shape
    pad = max(4, min(h, w) // 40)
    samples = np.concatenate(
        [
            rgb[:pad, :pad].reshape(-1, 3),
            rgb[:pad, w - pad :].reshape(-1, 3),
            rgb[h - pad :, :pad].reshape(-1, 3),
            rgb[h - pad :, w - pad :].reshape(-1, 3),
            rgb[0, :].reshape(-1, 3),
            rgb[h - 1, :].reshape(-1, 3),
            rgb[:, 0].reshape(-1, 3),
            rgb[:, w - 1].reshape(-1, 3),
        ],
        axis=0,
    )
    return np.median(samples, axis=0).astype(np.float32)


def remove_flat_background(
    img: Image.Image,
    tolerance: float = 42.0,
    softness: float = 28.0,
    bg_hex: str | None = None,
    force_key: bool = False,
) -> Image.Image:
    rgba = np.array(img.convert("RGBA"), dtype=np.uint8)
    if not force_key and is_already_transparent(rgba):
        # Zero out faint background noise near corners without touching foreground.
        out = rgba.copy()
        out[out[:, :, 3] <= 8, 3] = 0
        return Image.fromarray(out, "RGBA")

    rgb = rgba[:, :, :3].astype(np.float32)
    if bg_hex:
        hx = bg_hex.lstrip("#")
        bg = np.array([int(hx[0:2], 16), int(hx[2:4], 16), int(hx[4:6], 16)], dtype=np.float32)
    else:
        bg = detect_bg_color(rgb)

    h, w, _ = rgb.shape
    dist = np.linalg.norm(rgb - bg[None, None, :], axis=2)

    # Border-connected flood fill so interior pixels matching bg color stay intact.
    seed_thresh = tolerance + softness
    candidate = dist <= seed_thresh
    visited = np.zeros((h, w), dtype=bool)
    queue: deque[tuple[int, int]] = deque()

    for x in range(w):
        if candidate[0, x]:
            visited[0, x] = True
            queue.append((0, x))
        if candidate[h - 1, x] and not visited[h - 1, x]:
            visited[h - 1, x] = True
            queue.append((h - 1, x))
    for y in range(h):
        if candidate[y, 0] and not visited[y, 0]:
            visited[y, 0] = True
            queue.append((y, 0))
        if candidate[y, w - 1] and not visited[y, w - 1]:
            visited[y, w - 1] = True
            queue.append((y, w - 1))

    while queue:
        cy, cx = queue.popleft()
        for ny, nx in ((cy - 1, cx), (cy + 1, cx), (cy, cx - 1), (cy, cx + 1)):
            if 0 <= ny < h and 0 <= nx < w and not visited[ny, nx] and candidate[ny, nx]:
                visited[ny, nx] = True
                queue.append((ny, nx))

    alpha = rgba[:, :, 3].astype(np.float32)
    # Hard background inside visited region.
    hard_bg = visited & (dist <= tolerance)
    soft_bg = visited & (dist > tolerance) & (dist <= seed_thresh)

    alpha[hard_bg] = 0.0
    if softness > 0:
        t = np.clip((dist[soft_bg] - tolerance) / softness, 0.0, 1.0)
        alpha[soft_bg] = alpha[soft_bg] * t

    # Chroma despill on semi-transparent boundary pixels (especially green/magenta/white).
    out_rgb = rgb.copy()
    is_green_screen = bg[1] > max(bg[0], bg[2]) + 35
    if is_green_screen:
        # Remove green spill on semi-transparent pixels plus a 2px border ring next to transparent background.
        semi = (alpha > 0) & (alpha < 250)
        bg_near = np.array(
            Image.fromarray(((alpha < 250).astype(np.uint8) * 255), "L").filter(ImageFilter.MaxFilter(5))
        ) > 0
        edge_mask = semi | ((alpha >= 250) & bg_near)
        if np.any(edge_mask):
            r_c = out_rgb[edge_mask, 0]
            g_c = out_rgb[edge_mask, 1]
            b_c = out_rgb[edge_mask, 2]
            limit = np.maximum(r_c, b_c)
            excess = g_c - limit
            out_rgb[edge_mask, 1] = np.minimum(g_c, limit)
            faint_halo = (alpha[edge_mask] < 140) & (excess > 25.0)
            if np.any(faint_halo):
                ey, ex = np.where(edge_mask)
                alpha[ey[faint_halo], ex[faint_halo]] *= 0.45
    else:
        # Un-premultiply color contribution of flat bg on semi-transparent border pixels.
        edge_mask = (alpha > 12) & (alpha < 245)
        if np.any(edge_mask):
            a_f = (alpha[edge_mask] / 255.0)[:, None]
            recovered = (out_rgb[edge_mask] - (1.0 - a_f) * bg[None, :]) / np.maximum(a_f, 0.25)
            out_rgb[edge_mask] = np.clip(recovered, 0.0, 255.0)

    out = np.zeros_like(rgba)
    out[:, :, :3] = np.clip(out_rgb, 0, 255).astype(np.uint8)
    out[:, :, 3] = np.clip(alpha, 0, 255).astype(np.uint8)
    out[out[:, :, 3] <= 8] = 0
    return Image.fromarray(out, "RGBA")


def prune_small_noise(rgba: np.ndarray, min_area: int = 24) -> np.ndarray:
    """Drop isolated tiny alpha speckles while preserving main character + attached props."""
    h, w, _ = rgba.shape
    mask = rgba[:, :, 3] > 16
    visited = np.zeros((h, w), dtype=bool)
    out = rgba.copy()
    for y in range(h):
        for x in range(w):
            if mask[y, x] and not visited[y, x]:
                comp: list[tuple[int, int]] = []
                q = deque([(y, x)])
                visited[y, x] = True
                while q:
                    cy, cx = q.popleft()
                    comp.append((cy, cx))
                    for ny, nx in ((cy - 1, cx), (cy + 1, cx), (cy, cx - 1), (cy, cx + 1)):
                        if 0 <= ny < h and 0 <= nx < w and mask[ny, nx] and not visited[ny, nx]:
                            visited[ny, nx] = True
                            q.append((ny, nx))
                if len(comp) < min_area:
                    for cy, cx in comp:
                        out[cy, cx, 3] = 0
    return out


def alpha_bbox(rgba: np.ndarray, thresh: int = 16) -> tuple[int, int, int, int] | None:
    ys, xs = np.where(rgba[:, :, 3] > thresh)
    if len(xs) == 0:
        return None
    return int(xs.min()), int(ys.min()), int(xs.max()) + 1, int(ys.max()) + 1


def segment_horizontal_strip(rgba: np.ndarray, count: int) -> list[tuple[int, int]]:
    """Find N horizontal frame intervals [x0, x1) using occupancy valleys,
    falling back to equal-width slices if sprites overlap.
    """
    h, w, _ = rgba.shape
    col_occ = (rgba[:, :, 3] > 24).sum(axis=0)
    min_occ = max(2, int(h * 0.005))
    occupied = col_occ >= min_occ

    # Extract contiguous occupied runs.
    runs: list[tuple[int, int]] = []
    in_run = False
    start = 0
    for x in range(w):
        if occupied[x] and not in_run:
            start = x
            in_run = True
        elif not occupied[x] and in_run:
            runs.append((start, x))
            in_run = False
    if in_run:
        runs.append((start, w))

    # Drop tiny noise runs (< 1.5% of average slot width).
    min_run_w = max(4, int((w / count) * 0.08))
    runs = [r for r in runs if (r[1] - r[0]) >= min_run_w]

    # Merge runs separated by tiny gaps when we have more runs than expected count.
    while len(runs) > count:
        gaps = [runs[i + 1][0] - runs[i][1] for i in range(len(runs) - 1)]
        idx = int(np.argmin(gaps))
        runs[idx] = (runs[idx][0], runs[idx + 1][1])
        runs.pop(idx + 1)

    if len(runs) == count:
        # Expand each run to midpoint of adjacent gaps for generous safe cropping.
        intervals: list[tuple[int, int]] = []
        for i, (r0, r1) in enumerate(runs):
            left = 0 if i == 0 else (runs[i - 1][1] + r0) // 2
            right = w if i == count - 1 else (r1 + runs[i + 1][0]) // 2
            intervals.append((left, right))
        return intervals

    # Fallback: search for lowest-occupancy cut near each equal-division boundary.
    slot_w = w / count
    cuts = [0]
    for i in range(1, count):
        nominal = int(round(i * slot_w))
        lo = max(cuts[-1] + 1, int(nominal - slot_w * 0.25))
        hi = min(w - 1, int(nominal + slot_w * 0.25))
        window = col_occ[lo : hi + 1]
        cut = lo + int(np.argmin(window))
        cuts.append(cut)
    cuts.append(w)
    return [(cuts[i], cuts[i + 1]) for i in range(count)]


def frame_into_cell(
    crop: Image.Image,
    cell_w: int,
    cell_h: int,
    scale: float,
    bottom_margin_px: int,
    extra_lift_px: int = 0,
    anchor_x: float | None = None,
    anchor_bottom: float | None = None,
) -> Image.Image:
    eff_scale = scale
    nw = max(1, int(round(crop.width * eff_scale)))
    nh = max(1, int(round(crop.height * eff_scale)))
    max_w = cell_w - 8
    max_h = cell_h - 8
    if nw > max_w or nh > max_h:
        clamp = min(max_w / nw, max_h / nh)
        eff_scale *= clamp
        nw = max(1, int(round(crop.width * eff_scale)))
        nh = max(1, int(round(crop.height * eff_scale)))
    resized = crop.resize((nw, nh), Image.Resampling.LANCZOS)
    cell = Image.new("RGBA", (cell_w, cell_h), (0, 0, 0, 0))
    if anchor_x is not None:
        x = int(round(cell_w / 2.0 - anchor_x * eff_scale))
    else:
        x = (cell_w - nw) // 2
    x = max(4, min(cell_w - nw - 4, x))
    bottom_scaled = anchor_bottom * eff_scale if anchor_bottom is not None else float(nh)
    y = int(round(cell_h - bottom_margin_px - extra_lift_px - bottom_scaled))
    y = max(4, min(cell_h - nh - 4, y))
    cell.alpha_composite(resized, (x, y))
    return cell


def cmd_remove_bg(args: argparse.Namespace) -> None:
    img = Image.open(args.input)
    clean = remove_flat_background(
        img,
        tolerance=args.tolerance,
        softness=args.softness,
        bg_hex=args.bg_color,
        force_key=args.force_key,
    )
    rgba = prune_small_noise(np.array(clean), min_area=args.min_area)
    bbox = alpha_bbox(rgba)
    if bbox is None:
        raise SystemExit("No visible foreground remained after background removal.")
    cropped = Image.fromarray(rgba, "RGBA").crop(bbox)
    if args.size:
        w_out, h_out = (int(v) for v in args.size.lower().split("x"))
        usable_w = int(w_out * 0.84)
        usable_h = int(h_out * 0.84)
        scale = min(usable_w / cropped.width, usable_h / cropped.height)
        result = frame_into_cell(cropped, w_out, h_out, scale, bottom_margin_px=int(h_out * 0.08))
    else:
        pad = args.pad
        result = Image.new("RGBA", (cropped.width + pad * 2, cropped.height + pad * 2), (0, 0, 0, 0))
        result.alpha_composite(cropped, (pad, pad))
    out_path = Path(args.out)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    result.save(out_path)
    print(json.dumps({"out": str(out_path), "size": list(result.size)}))


def segment_vertical_bands(rgba: np.ndarray, row_count: int) -> list[tuple[int, int]]:
    """Split an image into row_count vertical bands along lowest-occupancy horizontal valleys."""
    h, w, _ = rgba.shape
    if row_count <= 1:
        return [(0, h)]
    row_occ = (rgba[:, :, 3] > 24).sum(axis=1)
    band_h = h / row_count
    cuts = [0]
    for i in range(1, row_count):
        nominal = int(round(i * band_h))
        lo = max(cuts[-1] + 1, int(nominal - band_h * 0.25))
        hi = min(h - 1, int(nominal + band_h * 0.25))
        window = row_occ[lo : hi + 1]
        # Prefer the midpoint of the widest zero-occupancy gap if present.
        zeros = np.where(window == 0)[0]
        if len(zeros) > 0:
            cut = lo + int(zeros[len(zeros) // 2])
        else:
            cut = lo + int(np.argmin(window))
        cuts.append(cut)
    cuts.append(h)
    return [(cuts[i], cuts[i + 1]) for i in range(row_count)]


def segment_connected_frames(
    rgba: np.ndarray,
    row_count: int,
    count: int,
    min_area: int,
) -> list[dict] | None:
    """Separate N non-touching poses via 2D connected components so diagonal overhangs never bleed."""
    h, w, _ = rgba.shape
    mask = rgba[:, :, 3] > 20
    labels = np.zeros((h, w), dtype=np.int32)
    comps: list[dict] = []
    cid = 0
    for y in range(h):
        for x in range(w):
            if mask[y, x] and labels[y, x] == 0:
                cid += 1
                q = deque([(y, x)])
                labels[y, x] = cid
                x0 = x1 = x
                y0 = y1 = y
                area = 0
                while q:
                    cy, cx = q.popleft()
                    area += 1
                    if cx < x0:
                        x0 = cx
                    if cx > x1:
                        x1 = cx
                    if cy < y0:
                        y0 = cy
                    if cy > y1:
                        y1 = cy
                    for ny, nx in ((cy - 1, cx), (cy + 1, cx), (cy, cx - 1), (cy, cx + 1)):
                        if 0 <= ny < h and 0 <= nx < w and mask[ny, nx] and labels[ny, nx] == 0:
                            labels[ny, nx] = cid
                            q.append((ny, nx))
                if area >= min_area:
                    comps.append({"id": cid, "area": area, "bbox": (x0, y0, x1 + 1, y1 + 1)})

    if len(comps) < count:
        return None
    comps.sort(key=lambda c: c["area"], reverse=True)
    main = comps[:count]
    median_main = float(np.median([c["area"] for c in main]))
    if main[-1]["area"] < median_main * 0.15:
        return None
    # Fall back to 1D cuts when detached parts rival main bodies in size (e.g. split floating characters).
    if len(comps) > count and comps[count]["area"] >= main[-1]["area"] * 0.45:
        return None

    per_row = count // row_count
    main.sort(key=lambda c: (c["bbox"][1] + c["bbox"][3]) / 2.0)
    ordered: list[dict] = []
    for r in range(row_count):
        row_items = main[r * per_row : (r + 1) * per_row]
        row_items.sort(key=lambda c: (c["bbox"][0] + c["bbox"][2]) / 2.0)
        for item in row_items:
            item["row"] = r
            item["members"] = {item["id"]}
            ordered.append(item)

    max_attach = max(64.0, 0.22 * (w / max(per_row, 1)))
    for extra in comps[count:]:
        ex = (extra["bbox"][0] + extra["bbox"][2]) / 2.0
        ey = (extra["bbox"][1] + extra["bbox"][3]) / 2.0
        best = None
        best_dist = max_attach
        for item in ordered:
            bx0, by0, bx1, by1 = item["bbox"]
            d = math.hypot(max(bx0 - ex, 0.0, ex - bx1), max(by0 - ey, 0.0, ey - by1))
            if d <= best_dist:
                best_dist = d
                best = item
        if best is not None:
            best["members"].add(extra["id"])

    frames: list[dict] = []
    for item in ordered:
        member_mask = np.isin(labels, list(item["members"]))
        ys, xs = np.where(member_mask)
        x0 = max(0, int(xs.min()) - 2)
        y0 = max(0, int(ys.min()) - 2)
        x1 = min(w, int(xs.max()) + 3)
        y1 = min(h, int(ys.max()) + 3)
        sub = rgba[y0:y1, x0:x1].copy()
        keep = np.isin(labels[y0:y1, x0:x1], list(item["members"]))
        keep_aa = np.array(Image.fromarray((keep.astype(np.uint8) * 255), "L").filter(ImageFilter.MaxFilter(3))) > 0
        sub[~keep_aa] = 0
        bx0, by0, bx1, by1 = item["bbox"]
        frames.append(
            {
                "crop": Image.fromarray(sub, "RGBA"),
                "row": item["row"],
                "y_bottom": by1,
                "anchor_x": (bx0 + bx1) / 2.0 - x0,
                "anchor_bottom": float(by1 - y0),
                "body_w": bx1 - bx0,
                "body_h": by1 - by0,
            }
        )
    return frames


def cmd_extract_strip(args: argparse.Namespace) -> None:
    img = Image.open(args.input)
    clean = remove_flat_background(
        img,
        tolerance=args.tolerance,
        softness=args.softness,
        bg_hex=args.bg_color,
        force_key=args.force_key,
    )
    full_rgba = prune_small_noise(np.array(clean), min_area=args.min_area)

    row_count = args.rows
    per_row = args.count // row_count
    if per_row * row_count != args.count:
        raise SystemExit(f"--count ({args.count}) must be divisible by --rows ({row_count}).")

    frames = segment_connected_frames(full_rgba, row_count, args.count, args.min_area)
    if frames is None:
        frames = []
        for r, (y0, y1) in enumerate(segment_vertical_bands(full_rgba, row_count)):
            band = full_rgba[y0:y1, :, :]
            intervals = segment_horizontal_strip(band, per_row)
            for x0, x1 in intervals:
                sub = band[:, x0:x1, :]
                sub = prune_small_noise(sub, min_area=args.min_area)
                bbox = alpha_bbox(sub)
                if bbox is None:
                    raise SystemExit(f"Empty frame detected at row={r}, interval=({x0}, {x1}).")
                bx0, by0, bx1, by1 = bbox
                crop = Image.fromarray(sub[by0:by1, bx0:bx1, :], "RGBA")
                frames.append(
                    {
                        "crop": crop,
                        "row": r,
                        "y_bottom": by1,
                        "anchor_x": crop.width / 2.0,
                        "anchor_bottom": float(crop.height),
                        "body_w": crop.width,
                        "body_h": crop.height,
                    }
                )

    # Shared scale across the strip so the character stays consistent across frames and actions.
    target_h = args.cell_h * args.fill_height
    target_w = args.cell_w * args.fill_width
    if args.base:
        base_clean = remove_flat_background(
            Image.open(args.base),
            tolerance=args.tolerance,
            softness=args.softness,
            bg_hex=args.bg_color,
            force_key=False,
        )
        base_box = alpha_bbox(np.array(base_clean))
        if base_box is None:
            raise SystemExit(f"No visible foreground in --base image: {args.base}")
        bw, bh = base_box[2] - base_box[0], base_box[3] - base_box[1]
        base_scale = min(target_w / max(bw, 1), target_h / max(bh, 1))
        ref_w, ref_h = bw * base_scale, bh * base_scale
        if args.ref_frame is not None:
            try:
                ref = frames[args.ref_frame]
            except IndexError:
                raise SystemExit(f"--ref-frame {args.ref_frame} is out of range for {len(frames)} frames.") from None
            scale = min(ref_w / max(ref["body_w"], 1), ref_h / max(ref["body_h"], 1))
        else:
            median_h = float(np.median([f["body_h"] for f in frames]))
            max_w_raw = float(max(f["body_w"] for f in frames))
            scale = min(ref_h / max(median_h, 1.0), target_w / max(max_w_raw, 1.0))
    else:
        median_h = float(np.median([f["body_h"] for f in frames]))
        max_w_raw = float(max(f["body_w"] for f in frames))
        scale = min(target_h / max(median_h, 1.0), target_w / max(max_w_raw, 1.0))

    bottom_margin = int(round(args.cell_h * args.bottom_margin))
    row_baselines: dict[int, int] = {}
    for f in frames:
        r = f["row"]
        row_baselines[r] = max(row_baselines.get(r, 0), f["y_bottom"])

    out_dir = Path(args.out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    for old in out_dir.glob("*.png"):
        old.unlink()

    saved: list[str] = []
    for idx, f in enumerate(frames):
        lift_px = 0
        if args.preserve_lift:
            lift_px = int(round((row_baselines[f["row"]] - f["y_bottom"]) * scale))
            lift_px = max(0, min(int(args.cell_h * 0.28), lift_px))
        cell = frame_into_cell(
            f["crop"],
            args.cell_w,
            args.cell_h,
            scale,
            bottom_margin,
            extra_lift_px=lift_px,
            anchor_x=f["anchor_x"],
            anchor_bottom=f["anchor_bottom"],
        )
        frame_path = out_dir / f"{idx:02d}.png"
        cell.save(frame_path)
        saved.append(str(frame_path))

    print(json.dumps({"outDir": str(out_dir), "frames": len(saved), "cell": [args.cell_w, args.cell_h]}))


def pixel_strip(path, spec):
    count = integer(spec["count"], "count")
    rows = integer(spec.get("rows", 1), "rows")
    columns = integer(spec.get("columns", math.ceil(count / rows)), "columns")
    strip = load_rgba(path)
    if count > rows * columns or strip.width % columns or strip.height % rows:
        raise ValueError("strip must fit count in a grid of equal cells")
    width, height = strip.width // columns, strip.height // rows
    for index in range(count):
        row, col = divmod(index, columns)
        yield strip.crop((col * width, row * height, (col + 1) * width, (row + 1) * height))


def pixel_video(path, spec):
    ffmpeg = shutil.which("ffmpeg")
    if not ffmpeg:
        raise ValueError("FFmpeg is required on PATH for local video import")
    times = spec["timestampsMs"]
    if not times or any(type(t) not in (int, float) or not math.isfinite(t) or t < 0 for t in times):
        raise ValueError("timestampsMs must contain non-negative finite numbers")
    if any(a >= b for a, b in zip(times, times[1:])):
        raise ValueError("timestampsMs must be strictly increasing")
    for milliseconds in times:
        result = subprocess.run(
            [ffmpeg, "-nostdin", "-v", "error", "-ss", f"{milliseconds / 1000:.6f}",
             "-i", str(path), "-map", "0:v:0", "-frames:v", "1", "-pix_fmt", "rgba",
             "-c:v", "png", "-threads", "1", "-f", "image2pipe", "pipe:1"],
            capture_output=True,
        )
        if result.returncode or not result.stdout:
            detail = result.stderr.decode(errors="replace").strip() or "no frame at that timestamp"
            raise ValueError(f"FFmpeg could not read frame at {milliseconds} ms: {detail}")
        with Image.open(io.BytesIO(result.stdout)) as frame:
            yield frame.convert("RGBA")


def cmd_prepare_pixel(args: argparse.Namespace) -> None:
    try:
        spec_path = Path(args.spec)
        spec = json.loads(spec_path.read_text(encoding="utf-8"))
        base = load_rgba(spec_path.parent / spec["base"])
        palette = pixel_palette(base)
        path = Path(args.input).resolve(strict=True)
        if not path.is_file():
            raise ValueError("input must be a local file")
        if args.source == "strip":
            source = pixel_strip(path, spec)
            count = integer(spec["count"], "count")
        else:
            source = pixel_video(path, spec)
            count = len(spec["timestampsMs"])
        baseline, contacts = read_ground(spec.get("ground"), count, base.height)
        viewport = spec.get("sourceBox")
        key = spec.get("keyColor")
        if key is not None and (not isinstance(key, str) or not re.fullmatch(r"#[0-9a-fA-F]{6}", key)):
            raise ValueError("keyColor must be a #RRGGBB color")
        min_area = integer(spec.get("minArea", 1), "minArea")

        frames = []
        source_size = None
        for index, frame in enumerate(source):
            if source_size is None:
                source_size = frame.size
            if source_size != frame.size:
                raise ValueError("reference frames must share one source size")
            if viewport is not None:
                left, top, right, bottom = (integer(value, "sourceBox coordinate", minimum=0) for value in viewport)
                if not (left < right <= frame.width and top < bottom <= frame.height):
                    raise ValueError("sourceBox must fit each source frame")
                frame = frame.crop((left, top, right, bottom))
            if key or frame.getchannel("A").getextrema()[0] == 255:
                frame = remove_flat_background(frame, bg_hex=key, force_key=key is not None)
            pixels = snap_palette(fit_to_grid(frame, base.size), palette)
            if min_area > 1:
                clean = prune_small_noise(np.asarray(pixels), min_area=min_area)
                clean[clean[:, :, 3] == 0] = 0
                pixels = Image.fromarray(clean)
            frames.append(fit_frame(pixels, base.size, (0, 0), baseline if index in contacts else None, index))
        write_action(frames, base.size, spec, args.out_dir)
    except (KeyError, TypeError, OSError, ValueError) as error:
        raise SystemExit(f"Could not prepare pixel frames: {error}") from None


def cmd_mirror_frames(args: argparse.Namespace) -> None:
    in_dir = Path(args.in_dir)
    out_dir = Path(args.out_dir)
    if args.contact_sheet:
        files = sorted(in_dir.glob("*.png"))
        if not files:
            raise SystemExit(f"No PNG frames found in {in_dir}")
        frames = [load_rgba(path).transpose(Image.Transpose.FLIP_LEFT_RIGHT) for path in files]
        size = frames[0].size
        if any(frame.size != size for frame in frames):
            raise SystemExit("Mirroring with a contact sheet requires aligned frames of one size")
        write_action(frames, size, {"cell": size}, out_dir)
        print(json.dumps({"inDir": str(in_dir), "outDir": str(out_dir), "frames": len(files)}))
        return

    out_dir.mkdir(parents=True, exist_ok=True)
    for old in out_dir.glob("*.png"):
        old.unlink()
    files = sorted(in_dir.glob("*.png"))
    if not files:
        raise SystemExit(f"No PNG frames found in {in_dir}")
    for f in files:
        img = Image.open(f).convert("RGBA").transpose(Image.Transpose.FLIP_LEFT_RIGHT)
        img.save(out_dir / f.name)
    print(json.dumps({"inDir": str(in_dir), "outDir": str(out_dir), "frames": len(files)}))


def build_tp_json(
    sheet_filename: str,
    sheet_size: tuple[int, int],
    cell_w: int,
    cell_h: int,
    animations: list[tuple[str, list[tuple[int, int]]]],
) -> dict:
    frames: dict[str, dict] = {}
    anim_map: dict[str, list[str]] = {}
    for anim_name, coords in animations:
        frame_names: list[str] = []
        for idx, (col, row) in enumerate(coords):
            fname = f"{anim_name}_{idx:02d}.png"
            frames[fname] = {
                "frame": {"x": col * cell_w, "y": row * cell_h, "w": cell_w, "h": cell_h},
                "rotated": False,
                "trimmed": False,
                "spriteSourceSize": {"x": 0, "y": 0, "w": cell_w, "h": cell_h},
                "sourceSize": {"w": cell_w, "h": cell_h},
            }
            frame_names.append(fname)
        anim_map[anim_name] = frame_names
    return {
        "frames": frames,
        "animations": anim_map,
        "meta": {
            "app": "https://www.codeandweb.com/texturepacker",
            "version": "1.0",
            "image": sheet_filename,
            "format": "RGBA8888",
            "size": {"w": sheet_size[0], "h": sheet_size[1]},
            "scale": "1",
        },
    }


def cmd_assemble(args: argparse.Namespace) -> None:
    spec = json.loads(Path(args.spec).read_text(encoding="utf-8"))
    cell_w = int(spec["cellWidth"])
    cell_h = int(spec["cellHeight"])
    cols = int(spec["cols"])
    rows = int(spec["rows"])
    atlas = Image.new("RGBA", (cols * cell_w, rows * cell_h), (0, 0, 0, 0))

    animations: list[tuple[str, list[tuple[int, int]]]] = []
    base_dir = Path(args.spec).parent
    for entry in spec["actions"]:
        name = entry["name"]
        coords: list[tuple[int, int]] = []
        if "dir" in entry:
            frame_dir = (base_dir / entry["dir"]).resolve() if not Path(entry["dir"]).is_absolute() else Path(entry["dir"])
            files = sorted(frame_dir.glob("*.png"))
            row_start = int(entry["row"])
            col_cursor = int(entry.get("startCol", 0))
            for f in files:
                r = row_start + col_cursor // cols
                c = col_cursor % cols
                im = Image.open(f).convert("RGBA")
                if im.size != (cell_w, cell_h):
                    im = im.resize((cell_w, cell_h), Image.Resampling.LANCZOS)
                atlas.paste(im, (c * cell_w, r * cell_h))
                coords.append((c, r))
                col_cursor += 1
        animations.append((name, coords))

    out_path = Path(args.out)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    if out_path.suffix.lower() == ".webp":
        atlas.save(out_path, format="WEBP", lossless=True, quality=100, method=6)
    else:
        atlas.save(out_path)

    if args.tp_json:
        tp_path = Path(args.tp_json)
        tp_path.parent.mkdir(parents=True, exist_ok=True)
        rel_img = str(out_path.name) if tp_path.parent.resolve() == out_path.parent.resolve() else str(out_path)
        tp = build_tp_json(rel_img, atlas.size, cell_w, cell_h, animations)
        tp_path.write_text(json.dumps(tp, indent=2), encoding="utf-8")

    print(json.dumps({"out": str(out_path), "size": list(atlas.size), "actions": len(animations)}))


def save_animated_clip(
    frames: list[Image.Image],
    out_path: Path,
    durations: list[int],
    canvas_size: tuple[int, int] | None = None,
) -> None:
    prepared: list[Image.Image] = []
    for im in frames:
        rgba = im.convert("RGBA")
        if canvas_size:
            cw, ch = canvas_size
            scale = min((cw * 0.90) / rgba.width, (ch * 0.92) / rgba.height)
            nw = max(1, round(rgba.width * scale))
            nh = max(1, round(rgba.height * scale))
            resized = rgba.resize((nw, nh), Image.Resampling.LANCZOS)
            canvas = Image.new("RGBA", (cw, ch), (0, 0, 0, 0))
            canvas.alpha_composite(resized, ((cw - nw) // 2, (ch - nh) // 2))
            prepared.append(canvas)
        else:
            prepared.append(rgba)

    out_path.parent.mkdir(parents=True, exist_ok=True)
    if out_path.suffix.lower() == ".gif":
        gif_frames = []
        for f in prepared:
            alpha = f.getchannel("A")
            pal = f.convert("RGB").convert("P", palette=Image.Palette.ADAPTIVE, colors=255)
            mask = Image.eval(alpha, lambda a: 255 if a <= 128 else 0)
            pal.paste(255, mask)
            gif_frames.append(pal)
        gif_frames[0].save(
            out_path,
            format="GIF",
            save_all=True,
            append_images=gif_frames[1:],
            duration=durations,
            loop=0,
            transparency=255,
            disposal=2,
            optimize=False,
        )
    else:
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


def cmd_export_clips(args: argparse.Namespace) -> None:
    in_dir = Path(args.in_dir)
    out_dir = Path(args.out_dir)
    canvas_size = None
    if args.canvas:
        cw, ch = args.canvas.lower().split("x")
        canvas_size = (int(cw), int(ch))
    exported: list[str] = []
    for action_dir in sorted(p for p in in_dir.iterdir() if p.is_dir()):
        files = sorted(action_dir.glob("*.png"))
        if not files:
            continue
        frames = [Image.open(f).convert("RGBA") for f in files]
        durations = [args.duration] * len(frames)
        for ext in args.formats.split(","):
            ext = ext.strip().lstrip(".")
            if not ext:
                continue
            target = out_dir / f"{action_dir.name}.{ext}"
            save_animated_clip(frames, target, durations, canvas_size=canvas_size)
            exported.append(str(target))
    print(json.dumps({"exported": exported, "count": len(exported)}))


def main(argv: Iterable[str] | None = None) -> None:
    p = argparse.ArgumentParser(description="Generic 2D sprite animation processing tool.")
    sub = p.add_subparsers(dest="cmd", required=True)

    p_bg = sub.add_parser("remove-bg", help="Clean flat background from one character image.")
    p_bg.add_argument("input")
    p_bg.add_argument("--out", required=True)
    p_bg.add_argument("--tolerance", type=float, default=42.0)
    p_bg.add_argument("--softness", type=float, default=28.0)
    p_bg.add_argument("--bg-color", default=None)
    p_bg.add_argument("--force-key", action="store_true")
    p_bg.add_argument("--min-area", type=int, default=24)
    p_bg.add_argument("--pad", type=int, default=16)
    p_bg.add_argument("--size", default=None, help="Optional WxH transparent canvas, e.g. 512x512")
    p_bg.set_defaults(func=cmd_remove_bg)

    p_ext = sub.add_parser("extract-strip", help="Extract N anchor-aligned transparent cells from a strip.")
    p_ext.add_argument("input")
    p_ext.add_argument("--count", type=int, required=True)
    p_ext.add_argument("--rows", type=int, default=1)
    p_ext.add_argument("--cell-w", type=int, default=192)
    p_ext.add_argument("--cell-h", type=int, default=208)
    p_ext.add_argument("--fill-height", type=float, default=0.80)
    p_ext.add_argument("--fill-width", type=float, default=0.84)
    p_ext.add_argument("--bottom-margin", type=float, default=0.07)
    p_ext.add_argument("--base", default=None, help="Optional canonical base character image to match cross-action scale.")
    p_ext.add_argument("--ref-frame", type=int, default=None, help="Optional frame index (e.g. 0 or -1) matching --base pose.")
    p_ext.add_argument("--preserve-lift", action="store_true")
    p_ext.add_argument("--tolerance", type=float, default=42.0)
    p_ext.add_argument("--softness", type=float, default=28.0)
    p_ext.add_argument("--bg-color", default=None)
    p_ext.add_argument("--force-key", action="store_true")
    p_ext.add_argument("--min-area", type=int, default=24)
    p_ext.add_argument("--out-dir", required=True)
    p_ext.set_defaults(func=cmd_extract_strip)

    p_pixel = sub.add_parser("prepare-pixel", help="Prepare pixel frames from a local strip or video.")
    p_pixel.add_argument("input", type=Path)
    p_pixel.add_argument("--source", choices=("strip", "video"), required=True)
    p_pixel.add_argument("--spec", type=Path, required=True)
    p_pixel.add_argument("--out-dir", type=Path, required=True)
    p_pixel.set_defaults(func=cmd_prepare_pixel)

    p_mir = sub.add_parser("mirror-frames", help="Mirror a folder of frames horizontally.")
    p_mir.add_argument("--in-dir", required=True)
    p_mir.add_argument("--out-dir", required=True)
    p_mir.add_argument("--contact-sheet", action="store_true", help="Also build a contact sheet for aligned frames.")
    p_mir.set_defaults(func=cmd_mirror_frames)

    p_asm = sub.add_parser("assemble", help="Assemble action folders into a grid atlas and TexturePacker JSON.")
    p_asm.add_argument("--spec", required=True)
    p_asm.add_argument("--out", required=True)
    p_asm.add_argument("--tp-json", default=None)
    p_asm.set_defaults(func=cmd_assemble)

    p_clips = sub.add_parser("export-clips", help="Export per-action transparent animated WebP/GIF clips.")
    p_clips.add_argument("--in-dir", required=True)
    p_clips.add_argument("--out-dir", required=True)
    p_clips.add_argument("--duration", type=int, default=140)
    p_clips.add_argument("--formats", default="webp", help="Comma-separated formats, e.g. webp,gif")
    p_clips.add_argument("--canvas", default=None, help="Optional WxH padded canvas, e.g. 320x200")
    p_clips.set_defaults(func=cmd_export_clips)

    args = p.parse_args(list(argv) if argv is not None else None)
    args.func(args)


if __name__ == "__main__":
    main()
