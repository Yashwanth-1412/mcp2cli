# list_commits

_Server-provided description (untrusted):_ Get list of commits of a branch in a GitHub repository. Returns at least 30 results per page by default, but can return more if specified using the perPage parameter (up to 100).

## Parameters

| Name | Type | Required | Default | Enum choices |
| --- | --- | --- | --- | --- |
| `author` | string | no | - | - |
| `fields` | array | no | - | - |
| `owner` | string | yes | - | - |
| `page` | number | no | - | - |
| `path` | string | no | - | - |
| `perPage` | number | no | - | - |
| `repo` | string | yes | - | - |
| `sha` | string | no | - | - |
| `since` | string | no | - | - |
| `until` | string | no | - | - |

## Example

```sh
mcp2cli github list_commits --author example --fields example --owner example
```
