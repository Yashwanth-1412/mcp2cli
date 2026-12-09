# search_users

_Server-provided description (untrusted):_ Find GitHub users by username, real name, or other profile information. Useful for locating developers, contributors, or team members.

## Parameters

| Name | Type | Required | Default | Enum choices |
| --- | --- | --- | --- | --- |
| `order` | string | no | - | asc, desc |
| `page` | number | no | - | - |
| `perPage` | number | no | - | - |
| `query` | string | yes | - | - |
| `sort` | string | no | - | followers, repositories, joined |

## Example

```sh
mcp2cli github search_users --order asc --page 1 --per-page 1
```
