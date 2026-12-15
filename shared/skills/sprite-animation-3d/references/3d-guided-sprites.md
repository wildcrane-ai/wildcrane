# 3D-Guided Sprite Sheets

1. Build a lightweight articulated proxy in Three.js (rendered in Chromium) or Blender. Match the approved body plan, keep grounded poses on the floor, and give attached parts room for follow-through. Use lateral scale `1/√sy` when stretching vertically by `sy` to preserve volume.
2. Render each action as a guide sheet with a fixed 24°–28° camera and room for vertical motion. Use one row of 4–5 frames at 16:9, a 2×3 grid at 3:2, or a 2×4 grid at 16:9.
3. Pass the approved character first and the pose sheet second via repeated `akb tool image --ref` flags. Match material and palette to the first and grid, poses, and angles to the second. Request a flat background, no shadows, grid lines, or text. Choose a contrasting key color for light details.
4. Run `skills/sprite-animation/scripts/sprite_sheet.py extract-strip` with the approved base and the sheet's row count. Use `--preserve-lift` for a single-row airborne action. Audit the frames over light and dark backdrops for fringing, erased highlights, scale drift, and angle order. Regenerate only defective sheets.
