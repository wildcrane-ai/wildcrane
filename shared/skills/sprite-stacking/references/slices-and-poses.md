# Slice and Pose Reference

## Carve

For each moving or stationary part, prepare four transparent PNGs from the same voxel grid sized to hold the intended detail at target resolution. Keep the full projection rectangles, including transparent margins. Use an external image generator as a design reference when useful, then align silhouettes and clean edges locally.

| File | Size | Orientation |
| --- | --- | --- |
| `top.png` | width × depth | Front at the top of the image |
| `side.png` | depth × height | View from +X, front at the left of the image |
| `front.png` | width × height | Viewed head-on |
| `back.png` | width × height | Viewed from behind, mirrored relative to the front axes |

```sh
uv run --script skills/sprite-stacking/scripts/sprite_stack.py carve views/head head.png \
  --normals head-normals.png --emissive head-emissive.png --emissive-color 48F3DC
```

Each output is ground-to-top, with each layer at its original width × depth. The layer count is the view height. Pixels at alpha ≥ 128 enter the silhouette. A voxel must be present in all four projections. The nearest supplied view colors the surviving voxels. Use dedicated palette colors for glowing details so the emissive mask selects the intended voxels. Repeat `--emissive-color` for multiple RGB colors or omit the auxiliary map options.

## Pose and render

Write a rig JSON sized to the target frame (default `scale: 1`):

```json
{
  "canvas": [192, 208],
  "scale": 1,
  "anchor": [96, 174],
  "pitch": 25,
  "parts": {
    "body": {"strip": "body.png", "layers": 72, "origin": [-32, -26, 0]},
    "head": {"strip": "head.png", "layers": 48, "origin": [-30, -24, 72], "pivot": [30, 24, 0], "normals": "head-normals.png", "emissive": "head-emissive.png"}
  }
}
```

- **Axes and scale.** Model XYZ are right, back, and up from the character's front view. `origin` places the bottom front-left corner of a part in world voxel units. `pivot` is relative to that origin. `anchor` places world zero in `canvas` pixels from the top-left. Final size is `canvas × scale` using nearest-neighbor resizing (`scale` defaults to `1`). Prefer building at native canvas resolution instead of enlarging a tiny prototype.
- **Pose file.** Map each action name to an ordered array of pose objects. `yaw` rotates the camera view, with 0 showing the front and +90 facing screen left. Optional `root` and named entries under `parts` take XYZ `rotate` in degrees, `translate` in voxels, and positive XYZ `scale`. They default to the rest pose. Pose and part `emission` values control the strength of the mask from 0 to 1.
- **Example pose.** `{"yaw": 0, "root": {"translate": [0, 0, 4]}, "parts": {"head": {"rotate": [8, 0, 15], "emission": 0.6}}}`
- **Clockwise turntable.** For a 16-step clockwise sweep starting from the back (12 o'clock), use `yaw = 180 + i × 22.5` with the same pose and anchor. Front, back, left, and right land at indices 8, 0, 12, and 4 respectively.

```sh
uv run --script skills/sprite-stacking/scripts/sprite_stack.py render rig.json poses.json actions
```

Rendering projects all occupied slices with a shared depth buffer and writes numbered RGBA PNGs per action. Check the loop at target size on light and dark backgrounds. Adjust the shared canvas or ground anchor if the renderer reports clipping. Use the Studio's packager for frame layout, previews, and exports.

Method reference: [Sprite Stacking by Daniel White](https://github.com/danielwh2/sprite-stacking/tree/9cdad390731c235c1fab6f743f5e1c0d6647e23d).
