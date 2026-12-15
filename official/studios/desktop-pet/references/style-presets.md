# Style Presets & Character Grounding

Use the presets to match the requested aesthetic in `character`. Choose the route that fits the source asset and motion.

## Built-in Style Presets

| Preset ID | Name | Visual Traits | Best For | Suggested Route |
| --- | --- | --- | --- | --- |
| `pixel` | Pixel Art / 复古像素 | Crisp pixel clusters, dark 1px outline, limited palette, no anti-aliased blur | Retro coding pets, terminal companions, classic Shimeji | 2D code |
| `voxel-pixel` | Voxel Pixel / 立体像素 | Crisp faceted volumes, bold angular silhouettes, optional lit pixels | Angular mechs, vehicles, armored bots, geometric companions that turn or articulate | Sprite stacking |
| `soft-sticker` | Soft Sticker / 软萌贴纸 | Chunky dark outline, cel shading, round chibi proportions, expressive eyes | Real pets converted from photos, cozy desk mascots | 2D strips |
| `anime` | Anime Mascot / 日系二次元 | Clean anime lineart, vibrant cel highlights, expressive hair/accessories | Original characters (OCs), VTuber / brand mascots | 2D strips |
| `plush` | Plush Toy / 毛绒公仔 | Soft stitched felt/plush texture, rounded limbs, button or embroidered eyes | Warm, cute companions with tactile charm | 3D proxy |
| `clay-3d` | Clay 3D / 3D 黏土 | Matte sculpted clay volume, soft studio lighting, chunky silhouette | Playful 3D-feel companions without rigging | 3D proxy |
| `flat-vector` | Flat Vector / 扁平矢量 | Clean geometric shapes, bold flat fills, crisp minimal contrast | Tech brand logos, minimal workspace mascots | 2D strips |
| `retro-terminal` | Retro Terminal / 复古终端 | High-contrast monochrome/amber/phosphor-green accents, CRT charm | Hacker / CLI-themed developer companions | 2D code |
| `cyber-tech` | Cyber Tech / 赛博科技 | Sleek mecha/hologram details, neon rim accents, crisp dark silhouette | Sci-fi bots, futuristic AI agent mascots | 3D proxy for sculpted forms, 2D strips for flat art |

## Grounding Rules

- **Photo-to-pet fidelity**: Preserve unmistakable markings (fur patches, ear shape, collar/scarf, eye color, breed silhouette) while simplifying fine fur noise so the character reads clearly at `192×208` cell size.
- **State props**: Define 1–2 signature props upfront (e.g., pen/keyboard for `running`, sign/flag for `waiting`, magnifying glass for `review`, sparks/sweatdrop for `failed`) and keep props overlapping the character silhouette so transparency keying stays clean.
- **Sprite stacking subjects**: Choose crisp, angular forms with unmistakable geometric landmarks (vehicles, mechs, armored bots, geometric props). Carve at native `192×208` cell resolution (`scale: 1`, typically ~96–150 voxels across the subject) rather than enlarging a tiny prototype—desktop pet shells scale the full cell down cleanly on screen.
- **Outfits & themes**: When the user asks for multiple outfits or seasonal variants (e.g. default, winter scarf, hoodie), lock the base character first, then generate each outfit as a consistent base character and package each as its own pet ID (`<id>-default`, `<id>-winter`).
