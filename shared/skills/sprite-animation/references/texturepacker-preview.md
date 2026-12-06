# Live Sprite Previews & Alignment

Show reviewers **finished live motion** — never raw JSON, static grid contact sheets, or internal revision diffs.

## Preview Options in WildCrane

- **Per-Scene Animated Gallery (`<Set>`)**: Export each action as a transparent Animated WebP padded to `16:10` (e.g. `320×200`) so `<Set>` renders every action playing live side-by-side in a visual grid without cropping.
- **TexturePacker viewer**: Put one TexturePacker JSON and its atlas in `<task-assets>/<pack>/`; the Studio preview build generates `index.html` and `source.zip` beside them.

  ```markdown
  <Asset bundle="asset:<pack>/" label="Sprite preview" />
  <Compare a="asset:<pack>/index.html" b="asset:<other>/index.html" />
  <Asset src="asset:<pack>/source.zip" label="Download originals" />
  ```

  Wrap multiple `<Asset bundle="asset:<pack>/" … />` items in `<Set>` to group related packs.

## TexturePacker Hash Example

```json
{
  "frames": {
    "idle_00.png": {
      "frame": { "x": 0, "y": 0, "w": 192, "h": 208 },
      "rotated": false,
      "trimmed": false,
      "spriteSourceSize": { "x": 0, "y": 0, "w": 192, "h": 208 },
      "sourceSize": { "w": 192, "h": 208 }
    }
  },
  "animations": {
    "idle": ["idle_00.png", "idle_01.png"]
  },
  "meta": {
    "app": "https://www.codeandweb.com/texturepacker",
    "version": "1.0",
    "image": "spritesheet.webp",
    "size": { "w": 1536, "h": 2288 },
    "scale": "1"
  }
}
```

## Cell Alignment Conventions

- **Padding**: Keep `6–10%` transparent margin around the character silhouette inside each cell so limbs and props never clip cell borders.
- **Anchor**: Align grounded actions to a consistent bottom-center baseline (`~8–10%` bottom margin). Allow vertical lift during jumps while keeping start and end frames on the shared baseline.
- **Consistent scale**: Normalize extracted frames to match the approved base character's height unless an action explicitly crouches or stretches.
