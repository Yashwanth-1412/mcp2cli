# list_pull_requests

_Server-provided description (untrusted):_ List pull requests in a GitHub repository. If the user specifies an author, then DO NOT use this tool and use the search_pull_requests tool instead.

## Parameters

| Name | Type | Required | Default | Enum choices |
| --- | --- | --- | --- | --- |
| `base` | string | no | - | - |
| `direction` | string | no | - | asc, desc |
| `fields` | array | no | - | - |
| `head` | string | no | - | - |
| `owner` | string | yes | - | - |
| `page` | number | no | - | - |
| `perPage` | number | no | - | - |
| `repo` | string | yes | - | - |
| `sort` | string | no | - | created, updated, popularity, long-running |
| `state` | string | no | - | open, closed, all |

## Example

```sh
mcp2cli github list_pull_requests --base example --direction asc --fields example
```
