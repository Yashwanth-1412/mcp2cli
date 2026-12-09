# search_pull_requests

_Server-provided description (untrusted):_ Search for pull requests in GitHub repositories using issues search syntax already scoped to is:pr

## Parameters

| Name | Type | Required | Default | Enum choices |
| --- | --- | --- | --- | --- |
| `fields` | array | no | - | - |
| `order` | string | no | - | asc, desc |
| `owner` | string | no | - | - |
| `page` | number | no | - | - |
| `perPage` | number | no | - | - |
| `query` | string | yes | - | - |
| `repo` | string | no | - | - |
| `sort` | string | no | - | comments, reactions, reactions-+1, reactions--1, reactions-smile, reactions-thi… |

## Example

```sh
mcp2cli github search_pull_requests --fields example --order asc --owner example
```
