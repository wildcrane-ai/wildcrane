#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.10"
# dependencies = ["numpy>=1.24", "pillow>=10"]
# ///
"""Render a named action from reusable pixel-art parts."""

import argparse
import json
import math
import sys
from pathlib import Path

import numpy as np
from PIL import Image, ImageColor

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "sprite-animation/scripts"))
from pixel_frames import fit_frame, integer, load_rgba, pixel_palette, read_ground, snap_palette, write_action


def angle_delta(angle):
    return (angle + 180) % 360 - 180


def pose_at(keys, frame, count):
    if not keys:
        return (0, 0, 0, 1, 1), True
    after = next((i for i, key in enumerate(keys) if key["frame"] > frame), 0)
    left, right = keys[after - 1], keys[after]
    span = (right["frame"] - left["frame"]) % count
    amount = (frame - left["frame"]) % count / span if span else 0

    def mix(name, default):
        start, end = left.get(name, default), right.get(name, default)
        return tuple(a + (b - a) * amount for a, b in zip(start, end, strict=True))

    angle = left.get("rotateDeg", 0)
    angle += angle_delta(right.get("rotateDeg", 0) - angle) * amount
    return (*mix("translate", (0, 0)), angle, *mix("scale", (1, 1))), left.get("visible", True)


def spring_follow(poses, lag):
    """Two cascaded one-pole filters with the steady state of the cyclic input."""
    count = len(poses)
    decay = lag / (lag + 2)
    weights = decay ** np.arange(count - 1, -1, -1)
    weights /= weights.sum()

    # Remove full turns while filtering so wrapped angles take the short path.
    angles = poses[:, 2]
    unwrapped = angles[0] + np.r_[0, np.cumsum(angle_delta(np.diff(angles)))]
    step = (unwrapped[-1] - unwrapped[0] + angle_delta(angles[0] - angles[-1])) / count
    poses[:, 2] = unwrapped - np.arange(count) * step
    for _ in range(2):
        previous = weights @ poses
        for index, target in enumerate(poses):
            previous = decay * previous + (1 - decay) * target
            poses[index] = previous
    poses[:, 2] += (np.arange(count) - lag) * step
    return poses


def track_poses(track, count):
    keys = sorted(track.get("keys", []), key=lambda key: key["frame"])
    frames = [integer(key["frame"], "key frame", minimum=0) for key in keys]
    if len(set(frames)) != len(frames) or any(frame >= count for frame in frames):
        raise ValueError("track keys must use unique frame indices inside the action")
    poses, visible = zip(*(pose_at(keys, index, count) for index in range(count)))
    poses = np.asarray(poses, dtype=float)
    if poses.shape != (count, 5) or not np.isfinite(poses).all() or np.any(poses[:, 3:] <= 0):
        raise ValueError("pose needs finite translation, rotation, and positive 2D scale")
    lag = float(track.get("spring", {}).get("lagFrames", 0))
    if not math.isfinite(lag) or lag < 0:
        raise ValueError("spring.lagFrames must be finite and non-negative")
    return spring_follow(poses, lag) if lag else poses, visible


def translation(point):
    x, y = point
    return np.array([[1, 0, x], [0, 1, y], [0, 0, 1]])


def pose_matrix(pose):
    x, y, angle, sx, sy = pose
    theta = math.radians(angle)
    c, s = math.cos(theta), math.sin(theta)
    return np.array([[c * sx, -s * sy, x], [s * sx, c * sy, y], [0, 0, 1]])


def parent_order(parts):
    ordered = {}
    for part in parts.values():
        chain = {}
        name = part["id"]
        while name is not None and name not in ordered:
            if name in chain:
                raise ValueError(f"Part {name!r} has a cyclic parent chain")
            if name not in parts:
                raise ValueError(f"Unknown parent {name!r}")
            chain[name] = parts[name]
            name = parts[name].get("parent")
        ordered.update((name, chain[name]) for name in reversed(chain))
    return ordered.values()


def add_outline(image, color):
    pixels = np.asarray(image).copy()
    opaque = pixels[:, :, 3] != 0
    fill = opaque & ~np.all(pixels[:, :, :3] == color[:3], axis=-1)
    neighbors = np.zeros_like(opaque)
    neighbors[1:, :] |= fill[:-1, :]
    neighbors[:-1, :] |= fill[1:, :]
    neighbors[:, 1:] |= fill[:, :-1]
    neighbors[:, :-1] |= fill[:, 1:]
    pixels[neighbors & ~opaque] = color
    return Image.fromarray(pixels)


def render_frame(size, parts, order, images, tracks, root, index, outline, baseline):
    root_poses, root_visible, root_pivot = root
    root_world = translation(root_pivot) @ pose_matrix(root_poses[index]) @ translation(-root_pivot)
    transforms = {}
    placements = {}
    for part in order:
        name = part["id"]
        parent_world, parent_visible = transforms.get(part.get("parent"), (root_world, root_visible[index]))
        poses, visibility = tracks[name]
        world = parent_world @ translation(part["offset"]) @ pose_matrix(poses[index])
        visible = parent_visible and visibility[index]
        transforms[name] = world, visible
        if visible:
            source_to_world = world @ translation(-np.asarray(part["pivot"]))
            x0, y0, x1, y1 = images[name].getchannel("A").getbbox()
            corners = source_to_world @ np.array([[x0, x0, x1, x1], [y0, y1, y0, y1], [1, 1, 1, 1]])
            placements[name] = source_to_world, corners[:2]

    if not placements:
        return Image.new("RGBA", size)

    edges = np.hstack([np.array([[0, size[0]], [0, size[1]]]), *(corners for _, corners in placements.values())])
    origin = np.floor(edges.min(axis=1)).astype(int) - 1
    width, height = np.ceil(edges.max(axis=1)).astype(int) - origin + 1
    if width > size[0] * 3 or height > size[1] * 3:
        raise ValueError(f"Frame {index} moves parts too far from the logical canvas")
    canvas = (int(width), int(height))

    frame = Image.new("RGBA", canvas)
    group = None
    plane = None
    for part in sorted(parts.values(), key=lambda item: item["z"]):
        name = part["id"]
        if name not in placements:
            continue
        transform, _ = placements[name]
        inverse = np.linalg.inv(transform) @ translation(origin)
        layer = images[name].transform(canvas, Image.Transform.AFFINE, inverse[:2].ravel(), Image.Resampling.NEAREST)
        next_group = part.get("outlineGroup") if outline else None
        if plane is not None and group != next_group:
            frame.alpha_composite(add_outline(plane, outline))
            plane = None
        if next_group is None:
            frame.alpha_composite(layer)
        else:
            if plane is None:
                plane = Image.new("RGBA", canvas)
            plane.alpha_composite(layer)
        group = next_group
    if plane is not None:
        frame.alpha_composite(add_outline(plane, outline))
    if outline and all(part.get("outlineGroup") is None for part in parts.values()):
        frame = add_outline(frame, outline)
    return fit_frame(frame, size, origin, baseline, index)


def render_action(rig_path, action_name, out_dir):
    rig = json.loads(rig_path.read_text(encoding="utf-8"))
    base = load_rgba(rig_path.parent / rig["base"])
    palette = pixel_palette(base)
    parts = {part["id"]: part for part in rig["parts"]}
    if not parts or len(parts) != len(rig["parts"]):
        raise ValueError("rig must have parts with unique IDs")
    order = parent_order(parts)
    images = {name: snap_palette(load_rgba(rig_path.parent / part["image"]), palette) for name, part in parts.items()}
    images = {name: image for name, image in images.items() if image.getchannel("A").getbbox() is not None}
    if len(images) != len(parts):
        raise ValueError(f"Parts without visible pixels: {', '.join(sorted(parts.keys() - images.keys()))}")

    if action_name not in rig["actions"]:
        raise ValueError(f"Unknown action {action_name!r}")
    action = rig["actions"][action_name]
    count = integer(action["count"], "count")
    action_tracks = action.get("tracks", {})
    if unknown := action_tracks.keys() - parts.keys():
        raise ValueError(f"Tracks name unknown parts: {', '.join(sorted(unknown))}")
    tracks = {name: track_poses(action_tracks.get(name, {}), count) for name in parts}
    root_spec = action.get("root", {})
    root = (*track_poses(root_spec, count), np.asarray(root_spec.get("pivot", (0, 0))))
    baseline, contacts = read_ground(action.get("ground"), count, base.height)
    outline = None
    if color := rig.get("outline"):
        outline = ImageColor.getcolor(color, "RGBA") if isinstance(color, str) else (*color[:3], 255)
        if outline[3] != 255 or not np.any(np.all(palette == outline[:3], axis=1)):
            raise ValueError("outline must be an opaque base palette color")

    frames = [
        render_frame(base.size, parts, order, images, tracks, root, index, outline, baseline if index in contacts else None)
        for index in range(count)
    ]
    write_action(frames, base.size, rig, out_dir)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--rig", type=Path, required=True)
    parser.add_argument("--action", required=True)
    parser.add_argument("--out-dir", type=Path, required=True)
    args = parser.parse_args()
    try:
        render_action(args.rig, args.action, args.out_dir)
    except (KeyError, TypeError, OSError, ValueError, np.linalg.LinAlgError) as error:
        parser.exit(1, f"Could not render pixel action: {error}\n")


if __name__ == "__main__":
    main()
