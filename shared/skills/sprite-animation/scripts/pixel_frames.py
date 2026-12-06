"""Shared logical grid, palette, and frame output for pixel actions."""

import math
import re
from pathlib import Path
from tempfile import TemporaryDirectory

import numpy as np
from PIL import Image


def load_rgba(path):
    with Image.open(path) as image:
        return image.convert("RGBA")


def integer(value, label, minimum=1):
    if type(value) is not int or value < minimum:
        raise ValueError(f"{label} must be an integer >= {minimum}")
    return value


def pixel_palette(base):
    values = np.asarray(base)
    palette = np.unique(values[values[:, :, 3] >= 128, :3], axis=0)
    if len(palette) == 0:
        raise ValueError("base must contain the approved opaque palette")
    return palette


def snap_palette(image, palette):
    pixels = np.asarray(image)
    opaque = pixels[:, :, 3] >= 128
    colors, mapping = np.unique(pixels[opaque, :3], axis=0, return_inverse=True)
    matches = np.empty_like(colors)
    reference = palette.astype(np.int32)
    for start in range(0, len(colors), 256):
        block = colors[start : start + 256].astype(np.int32)
        distance = ((block[:, None, :] - reference[None, :, :]) ** 2).sum(axis=2)
        matches[start : start + len(block)] = palette[distance.argmin(axis=1)]
    output = np.zeros_like(pixels)
    output[opaque, :3] = matches[mapping]
    output[opaque, 3] = 255
    return Image.fromarray(output)


def fit_to_grid(image, size):
    scale = min(width / length for width, length in zip(size, image.size))
    resized = image.resize(tuple(max(1, round(length * scale)) for length in image.size), Image.Resampling.NEAREST)
    grid = Image.new("RGBA", size)
    grid.paste(resized, ((grid.width - resized.width) // 2, grid.height - resized.height))
    return grid


def read_ground(spec, count, height):
    if spec is None:
        return None, set()
    baseline = integer(spec["baselineY"], "ground.baselineY", minimum=0)
    contacts = {integer(frame, "ground.contactFrames entry", minimum=0) for frame in spec["contactFrames"]}
    if baseline >= height or any(frame >= count for frame in contacts):
        raise ValueError("ground baseline or contact frame lies outside the action grid")
    return baseline, contacts


def fit_frame(image, size, origin, baseline, index):
    bounds = image.getchannel("A").getbbox()
    if bounds is None:
        raise ValueError(f"Frame {index} has no visible pixels")
    x, y = (bounds[0] + origin[0], bounds[1] + origin[1])
    width, height = bounds[2] - bounds[0], bounds[3] - bounds[1]
    if baseline is not None:
        y = baseline + 1 - height
    if x < 0 or y < 0 or x + width > size[0] or y + height > size[1]:
        raise ValueError(f"Frame {index} clips at the logical canvas edge")
    frame = Image.new("RGBA", size)
    frame.paste(image.crop(bounds), (x, y))
    return frame


def write_action(frames, size, spec, out_dir):
    width, height = (integer(value, "cell dimension") for value in spec["cell"])
    max_scale = min(width // size[0], height // size[1])
    scale = integer(spec.get("scale", max_scale), "scale")
    if scale > max_scale:
        raise ValueError("cell must fit the logical canvas at the requested integer scale")

    scaled = (size[0] * scale, size[1] * scale)
    offset = ((width - scaled[0]) // 2, height - scaled[1])
    columns = min(4, len(frames), 16383 // width)
    if not columns or height * math.ceil(len(frames) / columns) > 16383:
        raise ValueError("contact sheet exceeds WebP dimensions")
    sheet = Image.new("RGBA", (width * columns, height * math.ceil(len(frames) / columns)))

    out_dir = Path(out_dir).resolve()
    out_dir.parent.mkdir(parents=True, exist_ok=True)
    digits = max(2, len(str(len(frames) - 1)))
    with TemporaryDirectory(prefix=f".{out_dir.name}-", dir=out_dir.parent) as temp:
        stage = Path(temp)
        for index, frame in enumerate(frames):
            cell = Image.new("RGBA", (width, height))
            cell.paste(frame.resize(scaled, Image.Resampling.NEAREST), offset)
            cell.save(stage / f"{index:0{digits}d}.png")
            sheet.paste(cell, (index % columns * width, index // columns * height))
        sheet.save(stage / "contact-sheet.webp", lossless=True)

        out_dir.mkdir(exist_ok=True)
        lock = out_dir / ".pixel-write"
        try:
            lock.mkdir()
        except FileExistsError as error:
            raise ValueError(f"Another pixel action write is in progress in {out_dir}") from error
        try:
            staged = set(path.name for path in stage.iterdir())
            stale = [path for path in out_dir.iterdir() if re.fullmatch(r"[0-9]{2,}\.png", path.name) and path.name not in staged]
            # Keep the previous output available until all writes have succeeded.
            previous = stage / "previous"
            previous.mkdir()
            changed = []
            try:
                for path in stale + [out_dir / name for name in sorted(staged)]:
                    if path.exists():
                        if not path.is_file():
                            raise ValueError(f"Cannot replace non-file output {path}")
                        path.replace(previous / path.name)
                    changed.append(path)
                    if path.name in staged:
                        (stage / path.name).replace(path)
            except (OSError, ValueError, KeyboardInterrupt):
                restore_outputs(changed, previous)
                raise
        finally:
            lock.rmdir()


def restore_outputs(changed, previous):
    for path in changed:
        backup = previous / path.name
        if backup.exists():
            backup.replace(path)
        else:
            path.unlink(missing_ok=True)
