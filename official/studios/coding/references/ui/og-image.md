# OG images

- Start from a supplied reference, design from the project's brand, or search the catalog with `akb template search --category og` and fetch a match with `akb template get <name> --to <dir>`.
- Adapt the layout to the project's title, logo, and colors. Replace the template palette, sample copy, and demo assets.
- Follow the [Illustration guide](illustration.md) to declare a fixed canvas (default 1200 × 630 CSS px). Render at that size and check for overflow and unintended clipping.
- Show the render as an Asset in the `ui-design` Preview for review and refinement. For templates, record the name, fetched revision, and catalog preview URL. If there is no preview URL, link to a task asset showing that revision.
- After review, export a sharp PNG or JPEG at the intended dimensions. Add the image and its editable source to the repository, and set the page's `og:image` and related share-image metadata to the public image URL.
