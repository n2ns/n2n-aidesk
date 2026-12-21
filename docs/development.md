# Development

The repository is an npm workspaces monorepo (`packages/*` and the service application in [`service/`](../service)) with one root `package-lock.json`. Each package keeps its own `package.json`, `tsconfig.json`, `build` and `test` scripts. The packages built on `@n2ns/aidesk-core` depend on it by version range; inside the repository that range resolves to the local workspace.

## Build and Test

Requires Node.js 24 or later. Run everything from the repository root:

```bash
npm ci
npm run build      # all 6 packages in dependency order and the service
npm run typecheck  # all 6 packages, the service, tests and examples
npm test           # all package and service tests (they use temporary SQLite files)
```

A single package runs with `-w`, for example `npm test -w packages/aidesk-core`. Verify a package's tarball contents with `npm pack --dry-run -w packages/<name>`.

The CI workflow (`.github/workflows/ci.yml`) runs the same build, typecheck and tests on every push to `main` and every pull request.

## Releasing

All packages share one version. Pushing a tag `v<version>` runs `.github/workflows/publish.yml`: it checks that the tag matches every package's version (and that the packages built on `@n2ns/aidesk-core` depend on `^<version>` of it, `@n2ns/aidesk-embed` on that of `@n2ns/aidesk-widget`, and `@n2ns/aidesk-telegram` on that of `@n2ns/aidesk-web`) and that the service (`service/`, `@n2ns/aidesk-service`) has the same version and depends on `^<version>` of `@n2ns/aidesk-core`, `-tools`, `-web`, `-telegram` and `-embed`; it builds and tests, then publishes `@n2ns/aidesk-core`, `@n2ns/aidesk-tools`, `@n2ns/aidesk-web`, `@n2ns/aidesk-telegram`, `@n2ns/aidesk-widget`, `@n2ns/aidesk-embed` and last `@n2ns/aidesk-service` in that order through npm Trusted Publishing, with provenance. A rerun skips package versions that are already on npm.
