# list_branches

_Server-provided description (untrusted):_ List branches in a GitHub repository

## Parameters

| Name | Type | Required | Default | Enum choices |
| --- | --- | --- | --- | --- |
| `owner` | string | yes | - | - |
| `page` | number | no | - | - |
| `perPage` | number | no | - | - |
| `repo` | string | yes | - | - |

## Example

```sh
mcp2cli github list_branches --owner example --page 1 --per-page 1
```
