# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.1.0] - 2026-12-09

Initial release.

### Added

- Harness adapters for Claude Code, Cursor, Codex and OpenCode, reading both
  global and project configs.
- Import-by-reference into a local registry with transport-fingerprint dedupe
  and conflict-safe naming.
- Schema compiler that caches `tools/list` responses with a schema hash and
  detects drift.
- Direct spawn (default) and persistent daemon execution backends behind a
  common `ExecutionBackend` interface.
- Static skill generation: a lean `SKILL.md` index plus lazy per-tool
  references, with sanitized server-provided descriptions.
- Local usage statistics (`stats`) with aggregation, JSON output and reset.
- Full dynamic CLI: `init`, `scan`, `list`, `doctor`, `stats`, `remove`,
  `update`, `alias`, plus per-server/per-tool commands generated from cached
  schemas, with `--req-json` and `--stdin`.
- Pipe-first output shaping: `--pretty`, `--raw`, `--fields`, `--head`,
  `--max-bytes`, and non-zero exit on tool errors.
- Deterministic stdio and HTTP fixture servers with test suites, and CI across
  three operating systems and Node 20/22.

[Unreleased]: https://github.com/Yashwanth-1412/mcp2cli/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/Yashwanth-1412/mcp2cli/releases/tag/v0.1.0
