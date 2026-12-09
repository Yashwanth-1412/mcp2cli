# ui_get

_Server-provided description (untrusted):_ Fetch UI data for MCP Apps (labels, assignees, milestones, issue types, branches, issue fields, reviewers).

## Parameters

| Name | Type | Required | Default | Enum choices |
| --- | --- | --- | --- | --- |
| `method` | string | yes | - | labels, assignees, milestones, issue_types, branches, issue_fields, reviewers |
| `owner` | string | yes | - | - |
| `repo` | string | no | - | - |

## Example

```sh
mcp2cli github ui_get --method labels --owner example --repo example
```
