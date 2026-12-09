# list_releases

_Server-provided description (untrusted):_ List releases in a GitHub repository

## Parameters

| Name | Type | Required | Default | Enum choices |
| --- | --- | --- | --- | --- |
| `fields` | array | no | - | - |
| `owner` | string | yes | - | - |
| `page` | number | no | - | - |
| `perPage` | number | no | - | - |
| `repo` | string | yes | - | - |

## Example

```sh
mcp2cli github list_releases --fields example --owner example --page 1
```
