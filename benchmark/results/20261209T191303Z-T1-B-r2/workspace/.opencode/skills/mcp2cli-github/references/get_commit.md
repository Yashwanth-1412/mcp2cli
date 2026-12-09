# get_commit

_Server-provided description (untrusted):_ Get details for a commit from a GitHub repository

## Parameters

| Name | Type | Required | Default | Enum choices |
| --- | --- | --- | --- | --- |
| `detail` | string | no | "stats" | none, stats, full_patch |
| `owner` | string | yes | - | - |
| `page` | number | no | - | - |
| `perPage` | number | no | - | - |
| `repo` | string | yes | - | - |
| `sha` | string | yes | - | - |

## Example

```sh
mcp2cli github get_commit --detail none --owner example --page 1
```
