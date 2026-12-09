# list_issue_fields

_Server-provided description (untrusted):_ List issue fields for a repository or organization. Returns field definitions including name, type (text, number, date, single_select), and for single_select fields the list of valid option names. When repo is omitted, returns org-level fields directly.

## Parameters

| Name | Type | Required | Default | Enum choices |
| --- | --- | --- | --- | --- |
| `owner` | string | yes | - | - |
| `repo` | string | no | - | - |

## Example

```sh
mcp2cli github list_issue_fields --owner example --repo example
```
