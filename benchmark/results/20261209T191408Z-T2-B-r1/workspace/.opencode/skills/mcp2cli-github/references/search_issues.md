# search_issues

_Server-provided description (untrusted):_ Search issues using natural-language semantic matching. Best for conceptual or paraphrased queries (e.g. "login fails after password reset"). Already scoped to is:issue.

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
mcp2cli github search_issues --fields example --order asc --owner example
```
