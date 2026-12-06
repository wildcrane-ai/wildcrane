---
name: sprite-animation-code
description: Render and review deterministic pixel animation from approved art, layered parts, or supplied local motion references.
---

# Code-Only Sprite Animation

- **Prepare the art**: Use the approved logical sprite and palette. Make reusable layers with stable attachment points based on the character's actual structure. When an outlined sprite has bending or rotating parts, keep connected segments fill-only in shared `outlineGroup` planes and apply the post-composite outline.
- **Animate with the rig**: Use [render_rig.py](scripts/render_rig.py) to keyframe transforms and visibility. Lead motion from the core body arc with squash or stretch as needed, and offset paired or trailing parts by 1–2 frames with key timing or spring lag.
- **Import local motion**: Follow [the pixel motion workflow](references/pixel-motion.md) for a supplied strip or video. Ask for layered art or a motion reference when the available material cannot support the movement. Never hand-fill per-frame pixels or draw from a fixed limb template.
- **Keep pixel alignment**: Lock the logical grid, scale, and palette across the action. Align ground contacts and preserve intentional lift. Remove isolated noise in references while protecting intentional details.
- **Review and export**: Inspect the Contact Sheet for smooth vertical and loop transitions and play the loop at target size. Fix the rig or source selection and keep untouched action frames pixel-identical. Use the Studio’s existing package and preview workflow.
