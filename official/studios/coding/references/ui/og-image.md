# OG images

- Start from a supplied reference or from scratch when explicitly requested. Otherwise, search the catalog with `akb template search --category og` and fetch a match whose layout fits the brief (`akb template get <name> --to <dir>`); design from the project's brand only if the catalog is unavailable or no layout fits.
- Edit from the fetched template's source and preserve its visual style — composition, typography, proportions, and surface texture — while replacing its palette, copy, logo, and demo assets with the project's brand.
- Follow the [Illustration guide](illustration.md) to declare a fixed canvas (default 1200 × 630 CSS px). Render at that size, check for overflow and clipping, and visually verify style fidelity against the original template or reference.
- Show the render in the `ui-design` Preview: use `<Compare>` (`$WILDCRANE_DOCS_DIR/components/Compare.md`) to place our adapted render beside the original template or supplied reference (recording template name, fetched revision, and catalog preview URL); use `<Asset>` when designed from scratch.
- After review, export a sharp PNG or JPEG at the intended dimensions. Add the image and its editable source to the repository, and set the page's `og:image` and related share-image metadata to the public image URL.
