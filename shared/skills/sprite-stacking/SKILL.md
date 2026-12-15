---
name: sprite-stacking
description: Carve pixel volumes from top, side, front, and back orthographic art. Rotate and pose separate voxel slices to bake transparent 2.5D sprites for characters, vehicles, or props.
metadata:
  reference: https://github.com/danielwh2/sprite-stacking/tree/9cdad390731c235c1fab6f743f5e1c0d6647e23d
---

# Sprite Stacking

1. **Confirm the design.** Prepare a labeled orthographic four-view sheet (top, side, front, and back) on one voxel grid sized for the target detail—author at native resolution rather than scaling up a tiny prototype. Mark seams and pivots for moving parts.
2. **Carve the parts.** Split the approved art into stationary and moving pieces. Use [the slice and pose reference](references/slices-and-poses.md) to carve each piece from its four silhouettes, with optional normal and emissive strips. Check the carved silhouette from multiple sides, and add explicit parts for recesses or overlaps the silhouettes cannot describe.
3. **Bake the motion.** Set joint pivots, pose each part, and render all stacks into one transparent frame per pose with a fixed camera and ground anchor. Advance yaw in equal steps for directional playback and check the last-to-first joint and angle transitions.
4. **Review and package.** Inspect the ordered frames at target size for clipping, detached joints, depth-order errors, and lost lit details. Use the Studio's frame counts and packaging workflow. For atlas and animated clip exports outside the Studio, reuse `skills/sprite-animation/references/texturepacker-preview.md`.
