# Releasing

mcp2cli publishes to npm as `@yashwanth-1412/mcp2cli` (the unscoped name
was rejected by npm as too similar to the existing `cp-cli` package).
Releases are driven by git tags and the
[`publish` workflow](../.github/workflows/publish.yml). Nothing is published
from a developer machine.

## Preflight checklist

Run through this before tagging a release.

- [ ] **CI is green** on all operating systems and Node versions in the matrix
      (Linux/macOS/Windows × Node 20/22).
- [ ] **npm name is still available.** Re-check `@yashwanth-1412/mcp2cli` on
      the npm registry before tagging. If the name is taken, stop and revisit
      the package name.
- [ ] **You are logged in / authorized.** Locally confirm `npm whoami` works.
      In CI, the repository has a valid `NPM_TOKEN` secret: a granular token
      with publish rights for this package **and bypass-2FA enabled**
      (npm rejects publishes without it: E403).
- [ ] **Version bumped in `package.json` only.** The version lives in one place;
      do not hand-edit generated files.
- [ ] **CHANGELOG updated.** Move entries from `[Unreleased]` into a new version
      section, date it, and update the comparison links.
- [ ] **Tag pushed.** Create `vX.Y.Z` (tag must match the `package.json` version
      without the leading `v`; the workflow fails otherwise) and push it. The
      tag push triggers the publish workflow.
- [ ] **Verify the result.** Confirm the npm page shows the new version and
      provenance, and run `npx @yashwanth-1412/mcp2cli@X.Y.Z --version` from a clean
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

## Binary releases

Binaries are published as GitHub Release assets from the same `vX.Y.Z` tag
push that triggers the npm `publish` workflow — no separate tagging step.
The
[`release-binaries` workflow](../.github/workflows/release-binaries.yml) runs
on that tag push. It can also be run manually (`workflow_dispatch`):
`dry_run` builds all assets and lists them without creating a release, and a
non-dry run dispatched from a tag ref creates or updates the release (a
re-run replaces the assets of an existing release).

The build runs on `ubuntu-latest`: Bun cross-compiles every target via
`scripts/build-binary.mjs`, the host-native linux-x64 binary is smoke-tested
with `--version`, and the release job attaches a `checksums.txt` (SHA-256,
one `hash + basename` line per asset) alongside the binaries. The remaining
assets are cross-compiled and cannot run on the Linux runner, so they are
covered by the smoke test below and by checksum verification at install
time, not by execution in CI.

| Asset                     | OS      | Architecture |
| ------------------------- | ------- | ------------ |
| `mcp2cli-darwin-arm64`    | macOS   | ARM64        |
| `mcp2cli-darwin-x64`      | macOS   | x86_64       |
| `mcp2cli-linux-x64`       | Linux   | x86_64       |
| `mcp2cli-linux-arm64`     | Linux   | ARM64        |
| `mcp2cli-windows-x64.exe` | Windows | x86_64       |

`install.sh` (repo root) is the supported installer for macOS and Linux. It
detects the OS/architecture, downloads the matching asset from the latest
release (or the version given by `--version` / `MCP2CLI_VERSION`), verifies
the SHA-256 checksum against `checksums.txt` when available, and installs
`mcp2cli` into `~/.local/bin` (override with `--install-dir` /
`MCP2CLI_INSTALL_DIR`) without sudo. It prints a PATH hint instead of
editing rc files. On Windows `install.sh` refuses to run: use
`npm install -g @yashwanth-1412/mcp2cli` or download `mcp2cli-windows-x64.exe` from the
releases page manually.

Verify a downloaded binary against `checksums.txt` before running it:

```sh
sha256sum -c checksums.txt          # Linux (or: grep <asset> checksums.txt | sha256sum -c -)
shasum -a 256 -c checksums.txt      # macOS
```

Smoke-test checklist for a binary release:

- [ ] **Download** the linux-x64 asset and `checksums.txt` from the release.
- [ ] **Verify** its checksum (see above).
- [ ] **Run** `./mcp2cli-linux-x64 --version` and confirm it prints the
      release version.
- [ ] **Init on a fixture:** in a scratch environment with a fixture MCP
      server config, run `mcp2cli init` and confirm conversion succeeds.

## Rollback

- **Within 24 hours** of publishing, you can unpublish the version on npm. After
  that window npm no longer allows unpublishing; plan for this being permanent.
- **After the window**, the supported rollback is to **deprecate** the bad
  version with a message pointing at the fixed version:

  ```sh
  npm deprecate @yashwanth-1412/mcp2cli@X.Y.Z "Deprecated: upgrade to X.Y.(Z+1) — see <issue>"
  ```

  Then publish a fixed patch release.
- **Yank the tag** so the broken commit is not the obvious release point, and
  create a corrected tag for the fix. Avoid reusing a tag name that already
  published a version.
