# search_repositories

_Server-provided description (untrusted):_ Find GitHub repositories by name, description, readme, topics, or other metadata. Perfect for discovering projects, finding examples, or locating specific repositories across GitHub.

## Parameters

| Name | Type | Required | Default | Enum choices |
| --- | --- | --- | --- | --- |
| `minimal_output` | boolean | no | true | - |
| `order` | string | no | - | asc, desc |
| `page` | number | no | - | - |
| `perPage` | number | no | - | - |
| `query` | string | yes | - | - |
| `sort` | string | no | - | stars, forks, help-wanted-issues, updated |

## Example

```sh
mcp2cli github search_repositories --minimal-output --order asc --page 1
```
