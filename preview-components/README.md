# Preview Components

The CLI, Runner, Cloud, and Web import this private module directly from source. The
public repository snapshot includes it so the CLI and Runner can build from source.

- `src/builtin/` defines built-in Preview Component manifests.
- `src/internal/` holds asset references, dependency collection, schema checks, and preview rendering models.

Run `npm ci`, `npm run lint`, and `npm run build` in this directory.
