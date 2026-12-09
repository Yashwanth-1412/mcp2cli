---
name: mcp2cli-github
description: "Tools exposed by github via mcp2cli (27 tools)."
---

# mcp2cli-github

github — 27 tools available through `mcp2cli`.

## Command form

```sh
mcp2cli github <tool> --flag value
```

## Discovery

```sh
mcp2cli github --list
mcp2cli github --search <query>
mcp2cli github <tool> --help
```

## Routing guidance

- Canonical invocation: `mcp2cli github <tool> --flag value`.
- Inspect flags with `mcp2cli github <tool> --help` before composing calls.
- Pass nested or unusual parameters with `--req-json '<json>'` (or `--stdin`).
- Results are JSON on stdout: filter with `jq` before feeding another tool.
- Read-only tools (`get_commit`, `get_file_contents`, `get_label`, `get_latest_release`, `get_me`, `get_release_by_tag`, `get_tag`, `get_team_members`, `get_teams`, `issue_read`, `list_branches`, `list_commits`, `list_issue_fields`, `list_issue_types`, `list_issues`, `list_pull_requests`, `list_releases`, `list_repository_collaborators`, `list_tags`, `pull_request_read`, `search_code`, `search_commits`, `search_issues`, `search_pull_requests`, `search_repositories`, `search_users`, `ui_get`) are safe for bulk CLI use and pipelines.

## Piping results

```sh
mcp2cli github <tool> ... | jq '.'
mcp2cli github <tool> --req-json '{...}' | head -c 2000
```

Adjust the `jq` path to the tool's output shape; each reference lists the
top-level fields when the server advertises an output schema.

## Tools

| Tool | Summary |
| --- | --- |
| [`get_commit`](references/get_commit.md) | Get details for a commit from a GitHub repository |
| [`get_file_contents`](references/get_file_contents.md) | Get the contents of a file or directory from a GitHub repository |
| [`get_label`](references/get_label.md) | Get a specific label from a repository. |
| [`get_latest_release`](references/get_latest_release.md) | Get the latest release in a GitHub repository |
| [`get_me`](references/get_me.md) | Get details of the authenticated GitHub user. Use this when a request is about the user's own profile for Git… |
| [`get_release_by_tag`](references/get_release_by_tag.md) | Get a specific release by its tag name in a GitHub repository |
| [`get_tag`](references/get_tag.md) | Get details about a specific git tag in a GitHub repository |
| [`get_team_members`](references/get_team_members.md) | Get member usernames of a specific team in an organization. Limited to organizations accessible with current… |
| [`get_teams`](references/get_teams.md) | Get details of the teams the user is a member of. Limited to organizations accessible with current credentials |
| [`issue_read`](references/issue_read.md) | Get information about a specific issue in a GitHub repository. |
| [`list_branches`](references/list_branches.md) | List branches in a GitHub repository |
| [`list_commits`](references/list_commits.md) | Get list of commits of a branch in a GitHub repository. Returns at least 30 results per page by default, but… |
| [`list_issue_fields`](references/list_issue_fields.md) | List issue fields for a repository or organization. Returns field definitions including name, type (text, num… |
| [`list_issue_types`](references/list_issue_types.md) | List supported issue types for a repository or its owner organization. When repo is omitted, returns org-leve… |
| [`list_issues`](references/list_issues.md) | List issues in a GitHub repository. For pagination, use the 'endCursor' from the previous response's 'pageInf… |
| [`list_pull_requests`](references/list_pull_requests.md) | List pull requests in a GitHub repository. If the user specifies an author, then DO NOT use this tool and use… |
| [`list_releases`](references/list_releases.md) | List releases in a GitHub repository |
| [`list_repository_collaborators`](references/list_repository_collaborators.md) | List collaborators of a GitHub repository. Results are paginated; the response includes nextPage , prevPage ,… |
| [`list_tags`](references/list_tags.md) | List git tags in a GitHub repository |
| [`pull_request_read`](references/pull_request_read.md) | Get information on a specific pull request in GitHub repository. |
| [`search_code`](references/search_code.md) | Fast and precise code search across ALL GitHub repositories using GitHub's native search engine. Best for fin… |
| [`search_commits`](references/search_commits.md) | Search for commits across GitHub repositories using GitHub's commit search syntax. Useful for finding specifi… |
| [`search_issues`](references/search_issues.md) | Search issues using natural-language semantic matching. Best for conceptual or paraphrased queries (e.g. "log… |
| [`search_pull_requests`](references/search_pull_requests.md) | Search for pull requests in GitHub repositories using issues search syntax already scoped to is:pr |
| [`search_repositories`](references/search_repositories.md) | Find GitHub repositories by name, description, readme, topics, or other metadata. Perfect for discovering pro… |
| [`search_users`](references/search_users.md) | Find GitHub users by username, real name, or other profile information. Useful for locating developers, contr… |
| [`ui_get`](references/ui_get.md) | Fetch UI data for MCP Apps (labels, assignees, milestones, issue types, branches, issue fields, reviewers). |
