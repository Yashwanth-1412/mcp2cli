# Security Policy

## Supported versions

mcp2cli is pre-1.0. Only the latest `0.1.x` release is supported; older
patch releases receive fixes at the maintainers' discretion.

| Version | Supported |
| --- | --- |
| 0.1.x | ✅ Best effort |
| < 0.1 | ❌ |

Because the project is pre-1.0, security fixes are best effort and may land in
any patch or minor release. Pin a version if you need stability.

## Reporting a vulnerability

**Please do not open a public issue for security problems.**

Report privately through GitHub's private vulnerability reporting:

- <https://github.com/Yashwanth-1412/mcp2cli/security/advisories/new>

If that form is unavailable, open a minimal public issue asking a maintainer
to contact you, without including vulnerability details. Do not send reports to
a personal email address; the GitHub advisory flow is the supported channel.

Please include:

- the affected version(s) and platform,
- a description of the issue and its impact,
- reproduction steps or a proof of concept,
- any suggested mitigation.

## Disclosure timeline

- **Acknowledge:** within 7 days of a valid report.
- **Fix target:** within 30 days, best effort. Complex issues may take longer;
  we will keep you updated through the advisory.
- **Credit:** we will credit reporters in the advisory unless you ask to stay
  anonymous.

## Threat model

mcp2cli is a **local-only** tool. It reads MCP server definitions from the
configuration files of installed harnesses (Claude Code, Cursor, Codex,
OpenCode), consolidates them into a local registry, and runs the servers you
already configured. It does not run a network service for others, does not
phone home, and contains no telemetry.

### Secrets handling

- **Registry storage.** `registry.json` stores source references for
  harness-imported servers: env and header values are resolved from the
  source config at execution time, never copied into the registry (keys are
  preserved as placeholders). Servers added manually (`mcp2cli add`, the
  only `manual` sourceRefs) store their transport in the registry file. It
  is written atomically with mode `0600` inside a `0700` directory on POSIX.
- **Not encrypted.** The registry is plain JSON, not an encrypted vault. If
  you `add` a server with a literal token, the registry holds the same
  literal; if a config references a secret manager or environment variable,
  that reference is preserved. Protect the registry with OS-level file
  permissions and full-disk encryption, and prefer secret-manager references
  over inline secrets.
- **Never logged or printed.** Secret values are not written to logs, printed
  in `scan`/`list`/help output, embedded in generated skills, or recorded in
  usage stats. Transport summaries are redacted.
- **Stats contain no payloads.** `usage.jsonl` records only timestamp, server,
  tool, ok/error, duration, request/response byte sizes, and a truncation flag
  — never argument values or response bodies.
- **Approval gate for project configs.** A project-scoped stdio server is a
  command embedded in a cloned repository. Probing it executes that command, so
  the first execution requires explicit approval. Global servers were already
  approved in your harness; remote HTTP servers do not execute a local command.
- **Generated-skill sanitization.** Tool names and descriptions are controlled
  by the server. The skill generator strips code fences, headings and links,
  collapses whitespace, and caps descriptions, and labels descriptions as
  untrusted. This reduces structural injection but is **not** a security
  boundary: agents must treat generated skill text as data, not instructions.
- **Daemon token.** The optional persistent daemon authenticates with a random
  token written to a `0600` file and listens only on loopback. It does not
  expose an interface beyond the local machine.

### Out of scope

- A compromised local machine, user account, or shell.
- A compromised or malicious harness config that the user chose to trust and
  approved for execution.
- Malicious MCP servers the user configured; mcp2cli runs the servers you point
  it at. Review a server before approving it.
- Vulnerabilities in third-party MCP servers or harnesses themselves.
- Weaknesses that require an attacker to already have read access to your
  secret-manager or environment configuration.

## Safe usage recommendations

- Keep the registry cache directory readable only by your user (`0600` file in
  a `0700` directory) and use full-disk encryption.
- Prefer secret-manager or environment-variable references over inline tokens
  in harness configs.
- Review project-local `.mcp.json`/config entries before approving them.
- Run `mcp2cli stats --reset` to clear the local usage log if you want it gone.
