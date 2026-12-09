# list_repository_collaborators

_Server-provided description (untrusted):_ List collaborators of a GitHub repository. Results are paginated; the response includes nextPage , prevPage , firstPage , and lastPage fields. To get the next page, use the nextPage value as the page parameter.

## Parameters

| Name | Type | Required | Default | Enum choices |
| --- | --- | --- | --- | --- |
| `affiliation` | string | no | - | outside, direct, all |
| `owner` | string | yes | - | - |
| `page` | number | no | - | - |
| `perPage` | number | no | - | - |
| `repo` | string | yes | - | - |

## Example

```sh
mcp2cli github list_repository_collaborators --affiliation outside --owner example --page 1
```
