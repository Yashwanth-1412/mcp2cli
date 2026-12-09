# search_code

_Server-provided description (untrusted):_ Fast and precise code search across ALL GitHub repositories using GitHub's native search engine. Best for finding exact symbols, functions, classes, or specific code patterns.

## Parameters

| Name | Type | Required | Default | Enum choices |
| --- | --- | --- | --- | --- |
| `fields` | array | no | - | - |
| `order` | string | no | - | asc, desc |
| `page` | number | no | - | - |
| `perPage` | number | no | - | - |
| `query` | string | yes | - | - |
| `sort` | string | no | - | - |

## Example

```sh
mcp2cli github search_code --fields example --order asc --page 1
```
