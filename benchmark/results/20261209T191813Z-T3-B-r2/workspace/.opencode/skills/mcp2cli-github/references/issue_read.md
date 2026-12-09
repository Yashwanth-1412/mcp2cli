# issue_read

_Server-provided description (untrusted):_ Get information about a specific issue in a GitHub repository.

## Parameters

| Name | Type | Required | Default | Enum choices |
| --- | --- | --- | --- | --- |
| `issue_number` | number | yes | - | - |
| `method` | string | yes | - | get, get_comments, get_sub_issues, get_parent, get_labels |
| `owner` | string | yes | - | - |
| `page` | number | no | - | - |
| `perPage` | number | no | - | - |
| `repo` | string | yes | - | - |

## Example

```sh
mcp2cli github issue_read --issue-number 1 --method get --owner example
```
