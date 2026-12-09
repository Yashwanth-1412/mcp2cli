# pull_request_read

_Server-provided description (untrusted):_ Get information on a specific pull request in GitHub repository.

## Parameters

| Name | Type | Required | Default | Enum choices |
| --- | --- | --- | --- | --- |
| `after` | string | no | - | - |
| `method` | string | yes | - | get, get_diff, get_status, get_files, get_commits, get_review_comments, get_rev… |
| `owner` | string | yes | - | - |
| `page` | number | no | - | - |
| `perPage` | number | no | - | - |
| `pullNumber` | number | yes | - | - |
| `repo` | string | yes | - | - |

## Example

```sh
mcp2cli github pull_request_read --after example --method get --owner example
```
