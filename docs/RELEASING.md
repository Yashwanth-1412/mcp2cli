# Releasing

mcp2cli publishes to npm as `mcp2cli`. Releases are driven by git tags and the
[`publish` workflow](../.github/workflows/publish.yml). Nothing is published
from a developer machine.

## Preflight checklist

Run through this before tagging a release.

- [ ] **CI is green** on all operating systems and Node versions in the matrix
      (Linux/macOS/Windows × Node 20/22).
- [ ] **npm name is still available.** Re-check `mcp2cli` on the npm registry;
      it was free at research time but that can change. If the name is taken,
      stop and revisit the package name before tagging.
- [ ] **You are logged in / authorized.** Locally confirm `npm whoami` works.
      In CI, the repository has a valid `NPM_TOKEN` secret with publish rights.
- [ ] **Version bumped in `package.json` only.** The version lives in one place;
      do not hand-edit generated files.
- [ ] **CHANGELOG updated.** Move entries from `[Unreleased]` into a new version
      section, date it, and update the comparison links.
- [ ] **Tag pushed.** Create `vX.Y.Z` (tag must match the `package.json` version
      without the leading `v`; the workflow fails otherwise) and push it. The
      tag push triggers the publish workflow.
- [ ] **Verify the result.** Confirm the npm page shows the new version and
      provenance, and run `npx mcp2cli@X.Y.Z --version` from a clean
      environment (fresh shell, no local install).

## Versioning policy

mcp2cli follows [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

- **MAJOR** — breaking changes to the CLI, generated skill format or on-disk
  registry/state.
- **MINOR** — backward-compatible features. **While pre-1.0, a MINOR bump may
  include breaking changes** and is the normal channel for feature work.
- **PATCH** — backward-compatible bug and security fixes.

Before `1.0.0`, treat every release as potentially breaking and pin versions in
automation.

## Provenance

Releases are published with `npm publish --provenance` from GitHub Actions with
`id-token: write`. npm attaches a signed provenance statement linking the
published tarball to this repository, commit and workflow run. Consumers can
verify it on the npm package page; it makes the build's origin auditable but
does not by itself prove the code is safe.

## Rollback

- **Within 24 hours** of publishing, you can unpublish the version on npm. After
  that window npm no longer allows unpublishing; plan for this being permanent.
- **After the window**, the supported rollback is to **deprecate** the bad
  version with a message pointing at the fixed version:

  ```sh
  npm deprecate mcp2cli@X.Y.Z "Deprecated: upgrade to X.Y.(Z+1) — see <issue>"
  ```

  Then publish a fixed patch release.
- **Yank the tag** so the broken commit is not the obvious release point, and
  create a corrected tag for the fix. Avoid reusing a tag name that already
  published a version.
