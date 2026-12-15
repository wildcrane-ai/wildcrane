# /// script
# requires-python = ">=3.10"
# dependencies = ["numpy", "Pillow"]
# ///
"""Carve orthographic pixel art and bake articulated sprite stacks."""

import argparse
import json
import re
from pathlib import Path

import numpy as np
from PIL import Image


def read_png(path):
    with Image.open(path) as image:
        return np.array(image.convert("RGBA"))


def save_strip(path, volume):
    path.parent.mkdir(parents=True, exist_ok=True)
    Image.fromarray(np.concatenate(volume, axis=1)).save(path)


def carve(args):
    top, side, front, back = (
        read_png(args.views / f"{view}.png") for view in ("top", "side", "front", "back")
    )
    depth, width = top.shape[:2]
    height = front.shape[0]
    expected = ((height, depth), (height, width), (height, width))
    if tuple(view.shape[:2] for view in (side, front, back)) != expected:
        raise ValueError("Top, side, front and back projections must share one voxel grid (see the reference)")
    front, back, side = front[::-1], back[::-1, ::-1], side[::-1]
    occupied = (
        (top[None, ..., 3] >= 128)
        & (front[:, None, :, 3] >= 128)
        & (back[:, None, :, 3] >= 128)
        & (side[:, :, None, 3] >= 128)
    )
    if not occupied.any():
        raise ValueError("The four projections do not overlap")
    z, y, x = occupied.nonzero()
    distances = [
        y - occupied.argmax(axis=1)[z, x],
        depth - 1 - occupied[:, ::-1].argmax(axis=1)[z, x] - y,
        height - 1 - occupied[::-1].argmax(axis=0)[y, x] - z,
        width - 1 - occupied[:, :, ::-1].argmax(axis=2)[z, y] - x,
    ]
    views = np.array([front[z, x], back[z, x], top[y, x], side[z, y]])
    volume = np.zeros(occupied.shape + (4,), dtype=np.uint8)
    volume[z, y, x, :3] = views[np.argmin(distances, axis=0), np.arange(len(x)), :3]
    volume[z, y, x, 3] = 255
    save_strip(args.out, volume)

    if args.normals:
        padded = np.pad(occupied.astype(float), 1)
        normals = np.stack([
            padded[1:-1, 1:-1, :-2] - padded[1:-1, 1:-1, 2:],
            padded[1:-1, :-2, 1:-1] - padded[1:-1, 2:, 1:-1],
            padded[:-2, 1:-1, 1:-1] - padded[2:, 1:-1, 1:-1],
        ], axis=-1)
        magnitude = np.linalg.norm(normals, axis=-1, keepdims=True)
        normals /= np.maximum(magnitude, 1)
        encoded = volume.copy()
        encoded[..., :3] = np.rint(127.5 * (normals + 1))
        save_strip(args.normals, encoded)
    if args.emissive:
        mask = np.zeros(occupied.shape, dtype=bool)
        for color in args.emissive_color:
            rgb = np.frombuffer(bytes.fromhex(color), dtype=np.uint8)
            mask |= (volume[..., :3] == rgb).all(axis=-1) & occupied
        save_strip(args.emissive, np.where(mask[..., None], volume, 0).astype(np.uint8))


def load_strip(path, count):
    strip = read_png(path)
    if count < 1 or strip.shape[1] % count:
        raise ValueError(f"{path}: slice count must divide the strip width")
    return np.stack(np.split(strip, count, axis=1))


def surface_faces(base, definition):
    layers = definition["layers"]
    volume = load_strip(base / definition["strip"], layers)
    normals = load_strip(base / definition["normals"], layers) if "normals" in definition else None
    emissive = load_strip(base / definition["emissive"], layers)[..., 3] if "emissive" in definition else None
    if normals is not None and normals.shape != volume.shape:
        raise ValueError("Normal and color strips must have matching slice sizes")
    if emissive is not None and emissive.shape != volume.shape[:3]:
        raise ValueError("Emissive and color strips must have matching slice sizes")
    solid = volume[..., 3] > 0
    padded = np.pad(solid, 1)
    axes = np.eye(3)
    faces = []
    for axis, normal in enumerate(axes):
        tangents = axes[[index for index in range(3) if index != axis]]
        for sign in (-1, 1):
            neighbor = [slice(1, -1)] * 3
            neighbor[2 - axis] = slice(None, -2) if sign < 0 else slice(2, None)
            z, y, x = (solid & ~padded[tuple(neighbor)]).nonzero()
            if not len(x):
                continue
            corners = np.column_stack((x, y, z)) + normal * (sign > 0)
            idx = z, y, x
            face_normal = sign * normal
            lighting = np.broadcast_to(face_normal, corners.shape).copy()
            if normals is not None:
                smooth = normals[idx][:, :3] / 127.5 - 1
                length = np.linalg.norm(smooth, axis=1)
                usable = (length > 0.02) & (smooth @ face_normal > 0)
                lighting[usable] = smooth[usable] / length[usable, None]
            glow = np.zeros(len(x)) if emissive is None else emissive[idx] / 255
            faces.append((corners, tangents, face_normal, lighting, volume[idx], glow))
    return faces


def rotation(angles):
    x, y, z = np.radians(angles)
    cx, cy, cz = np.cos([x, y, z])
    sx, sy, sz = np.sin([x, y, z])
    around_x = np.array([[1, 0, 0], [0, cx, -sx], [0, sx, cx]])
    around_y = np.array([[cy, 0, sy], [0, 1, 0], [-sy, 0, cy]])
    around_z = np.array([[cz, -sz, 0], [sz, cz, 0], [0, 0, 1]])
    return around_z @ around_y @ around_x


def transform(pose, pivot):
    scale = np.asarray(pose.get("scale", [1, 1, 1]), dtype=float)
    if scale.shape != (3,) or not np.isfinite(scale).all() or np.any(scale <= 0):
        raise ValueError("Scale needs three positive finite values")
    matrix = rotation(pose.get("rotate", [0, 0, 0])) * scale
    return matrix, np.asarray(pose.get("translate", [0, 0, 0])) + pivot - matrix @ pivot


def camera(yaw, pitch):
    sx, sy = np.sin(np.radians([yaw, pitch]))
    cx, cy = np.cos(np.radians([yaw, pitch]))
    return np.array([[cx, sx, 0], [sx * sy, -cx * sy, -cy], [sx * cy, -cx * cy, sy]])


def face_pixels(corners, edges):
    # Test pixel centers against each projected voxel face.
    extent = np.stack([np.zeros(2), edges[0, :2], edges[1, :2], edges[:, :2].sum(axis=0)])
    low = np.floor(corners[:, :2] + extent.min(axis=0)).astype(int)
    width, height = np.ceil(np.ptp(extent, axis=0)).astype(int) + 1
    dx, dy = np.meshgrid(np.arange(width), np.arange(height))
    pixels = low[:, None] + np.column_stack((dx.ravel(), dy.ravel()))
    weights = (pixels + 0.5 - corners[:, None, :2]) @ np.linalg.inv(edges[:, :2])
    face, point = np.where(((weights >= -1e-8) & (weights <= 1 + 1e-8)).all(axis=-1))
    depths = corners[face, 2] + weights[face, point] @ edges[:, 2]
    return pixels[face, point], depths, face


def render_frame(canvas, pitch, anchor, parts, pose):
    view = camera(pose.get("yaw", 0), pitch)
    root, offset = transform(pose.get("root", {}), np.zeros(3))
    light = np.array([-0.45, -0.55, 0.70])
    image = np.zeros((canvas[1], canvas[0], 4), dtype=np.uint8)
    coordinates, depths, colors = [], [], []
    part_poses = pose.get("parts", {})
    if extra := set(part_poses) - set(parts):
        raise ValueError(f"Unknown parts in pose: {', '.join(sorted(extra))}")
    for name, (origin, pivot, faces) in parts.items():
        part = part_poses.get(name, {})
        local, shift = transform(part, pivot)
        linear = root @ local
        orient = np.linalg.inv(linear)
        projection = (view @ linear).T
        translation = view @ (root @ (origin + shift) + offset) + anchor
        for corners, edges, normal, lighting, rgba, glow in faces:
            if normal @ orient @ view[2] <= 1e-8:
                continue
            pixels, depth, index = face_pixels(corners @ projection + translation, edges @ projection)
            world_normals = lighting @ orient
            world_normals /= np.linalg.norm(world_normals, axis=1, keepdims=True)
            diffuse = 0.69 + 0.31 * np.maximum(world_normals @ light, 0)
            emission = np.clip(pose.get("emission", 1) * part.get("emission", 1), 0, 1)
            shade = diffuse + (1 - diffuse) * glow * emission
            shaded = rgba.copy()
            shaded[:, :3] = np.rint(rgba[:, :3] * shade[:, None])
            coordinates.append(pixels)
            depths.append(depth)
            colors.append(shaded[index])
    if not depths:
        raise ValueError("Pose has no visible surfaces")
    xy, depth, rgba = map(np.concatenate, (coordinates, depths, colors))
    if not len(xy) or np.any((xy < 0) | (xy >= canvas)):
        raise ValueError("Pose is empty or clipped; check canvas, anchor and motion bounds")
    # Keep the closest sample at each pixel across every part.
    flat = xy[:, 1] * canvas[0] + xy[:, 0]
    order = np.lexsort((-depth, flat))
    winners = order[np.r_[True, np.diff(flat[order]) != 0]]
    image[xy[winners, 1], xy[winners, 0]] = rgba[winners]
    return Image.fromarray(image)


def render(args):
    rig = json.loads(args.rig.read_text())
    actions = json.loads(args.poses.read_text())
    parts = {
        name: (
            np.asarray(part.get("origin", [0, 0, 0]), dtype=float),
            np.asarray(part.get("pivot", [0, 0, 0]), dtype=float),
            surface_faces(args.rig.parent, part),
        )
        for name, part in rig["parts"].items()
    }
    canvas = tuple(rig["canvas"])
    scale = rig.get("scale", 1)
    anchor = np.array([*rig["anchor"], 0])
    for action, poses in actions.items():
        if not re.fullmatch(r"[a-z0-9]+(?:-[a-z0-9]+)*", action) or not poses:
            raise ValueError(f"{action!r}: expected a kebab-case action and at least one pose")
        directory = args.out / action
        paths = [directory / f"{index:02d}.png" for index in range(len(poses))]
        if set(directory.glob("*.png")) - set(paths):
            raise ValueError(f"{directory}: remove stale frames or render into a new folder")
        frames = [render_frame(canvas, rig.get("pitch", 25), anchor, parts, pose) for pose in poses]
        directory.mkdir(parents=True, exist_ok=True)
        for path, frame in zip(paths, frames):
            (frame if scale == 1 else frame.resize(tuple(size * scale for size in canvas), Image.Resampling.NEAREST)).save(path)


def hex_color(value):
    value = value.removeprefix("#")
    if not re.fullmatch("[a-fA-F0-9]{6}", value):
        raise argparse.ArgumentTypeError("expected a six-digit RGB hex color")
    return value


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(required=True)
    p = commands.add_parser("carve")
    p.add_argument("views", type=Path)
    p.add_argument("out", type=Path)
    p.add_argument("--normals", type=Path)
    p.add_argument("--emissive", type=Path)
    p.add_argument("--emissive-color", action="append", type=hex_color, default=[])
    p.set_defaults(run=carve)
    p = commands.add_parser("render")
    p.add_argument("rig", type=Path)
    p.add_argument("poses", type=Path)
    p.add_argument("out", type=Path)
    p.set_defaults(run=render)
    args = parser.parse_args()
    if getattr(args, "emissive", None) and not args.emissive_color:
        parser.error("--emissive requires at least one --emissive-color")
    try:
        args.run(args)
    except (ValueError, KeyError, OSError) as error:
        parser.error(str(error))


if __name__ == "__main__":
    main()
