# search_commits

_Server-provided description (untrusted):_ Search for commits across GitHub repositories using GitHub's commit search syntax. Useful for finding specific changes, authors, or messages across one or many repositories. Searches the default branch only.

## Parameters

| Name | Type | Required | Default | Enum choices |
| --- | --- | --- | --- | --- |
| `order` | string | no | - | asc, desc |
| `page` | number | no | - | - |
| `perPage` | number | no | - | - |
| `query` | string | yes | - | - |
| `sort` | string | no | - | author-date, committer-date |

## Example

```sh
mcp2cli github search_commits --order asc --page 1 --per-page 1
```
