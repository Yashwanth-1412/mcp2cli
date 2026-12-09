# list_issues

_Server-provided description (untrusted):_ List issues in a GitHub repository. For pagination, use the 'endCursor' from the previous response's 'pageInfo' in the 'after' parameter.

## Parameters

| Name | Type | Required | Default | Enum choices |
| --- | --- | --- | --- | --- |
| `after` | string | no | - | - |
| `direction` | string | no | - | ASC, DESC |
| `field_filters` | array | no | - | - |
| `fields` | array | no | - | - |
| `labels` | array | no | - | - |
| `orderBy` | string | no | - | CREATED_AT, UPDATED_AT, COMMENTS |
| `owner` | string | yes | - | - |
| `perPage` | number | no | - | - |
| `repo` | string | yes | - | - |
| `since` | string | no | - | - |
| `state` | string | no | - | OPEN, CLOSED |

## Example

```sh
mcp2cli github list_issues --after example --direction ASC --field-filters example
```
