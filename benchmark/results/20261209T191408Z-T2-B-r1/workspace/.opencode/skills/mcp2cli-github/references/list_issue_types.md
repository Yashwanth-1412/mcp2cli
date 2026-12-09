# list_issue_types

_Server-provided description (untrusted):_ List supported issue types for a repository or its owner organization. When repo is omitted, returns org-level issue types directly.

## Parameters

| Name | Type | Required | Default | Enum choices |
| --- | --- | --- | --- | --- |
| `owner` | string | yes | - | - |
| `repo` | string | no | - | - |

## Example

```sh
mcp2cli github list_issue_types --owner example --repo example
```
