---
name: sprite-animation-3d
description: Animate 3D-styled characters as 2D sprites using a local 3D pose proxy and image repainting, or render transparent frames from an available 3D rig.
---

# 3D Sprite Animation

- **Confirm the character**: Lock the silhouette, proportions, material, and palette with approved reference art.
- **Proxy and repaint**: Use [3D-guided sprite sheets](references/3d-guided-sprites.md) when a 3D proxy can guide foreshortening, turns, or squash and stretch while an image model supplies the final surface finish.
- **Render a model directly**: When a usable 3D asset and renderer are available, keep the agreed camera, lighting, ground origin, and action timing fixed across exports. Render numbered RGBA PNGs per action on the target canvas. A future 3D asset generator can supply this same input.
- **Reuse post-processing**: For flattened pose sheets, use the shared tools in `skills/sprite-animation/references/texturepacker-preview.md`. Direct alpha renders go straight to the same aligned frame folders. Inspect the silhouette and adjacent poses at target size before using the Studio's packager.
