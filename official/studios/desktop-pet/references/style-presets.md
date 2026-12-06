# Style Presets & Character Grounding

Use these presets in Stage 1 (`character`) to match the requested aesthetic or propose 2–3 distinct options when the user does not specify a style.

## Built-in Style Presets

| Preset ID | Name | Visual Traits | Best For |
| --- | --- | --- | --- |
| `pixel` | Pixel Art / 复古像素 | Crisp pixel clusters, dark 1px outline, limited palette, no anti-aliased blur | Retro coding pets, terminal companions, classic Shimeji |
| `soft-sticker` | Soft Sticker / 软萌贴纸 | Chunky dark outline, cel shading, round chibi proportions, expressive eyes | Real pets converted from photos, cozy desk mascots |
| `anime` | Anime Mascot / 日系二次元 | Clean anime lineart, vibrant cel highlights, expressive hair/accessories | Original characters (OCs), VTuber / brand mascots |
| `plush` | Plush Toy / 毛绒公仔 | Soft stitched felt/plush texture, rounded limbs, button or embroidered eyes | Warm, cute companions with tactile charm |
| `clay-3d` | Clay 3D / 3D 黏土 | Matte sculpted clay volume, soft studio lighting, chunky silhouette | Playful 3D-feel companions without rigging |
| `flat-vector` | Flat Vector / 扁平矢量 | Clean geometric shapes, bold flat fills, crisp minimal contrast | Tech brand logos, minimal workspace mascots |
| `retro-terminal` | Retro Terminal / 复古终端 | High-contrast monochrome/amber/phosphor-green accents, CRT charm | Hacker / CLI-themed developer companions |
| `cyber-tech` | Cyber Tech / 赛博科技 | Sleek mecha/hologram details, neon rim accents, crisp dark silhouette | Sci-fi bots, futuristic AI agent mascots |

## Grounding Rules

- **Photo-to-pet fidelity**: Preserve unmistakable markings (fur patches, ear shape, collar/scarf, eye color, breed silhouette) while simplifying fine fur noise so the character reads clearly at `192×208` cell size.
- **State props**: Define 1–2 signature props upfront (e.g., pen/keyboard for `running`, sign/flag for `waiting`, magnifying glass for `review`, sparks/sweatdrop for `failed`) and keep props overlapping the character silhouette so transparency keying stays clean.
- **Outfits & themes**: When the user asks for multiple outfits or seasonal variants (e.g. default, winter scarf, hoodie), lock the base character first, then generate each outfit as a consistent base character and package each as its own pet ID (`<id>-default`, `<id>-winter`).
