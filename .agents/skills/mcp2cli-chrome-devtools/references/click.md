# click

_Server-provided description (untrusted):_ Clicks on the provided element

## Parameters

| Name | Type | Required | Default | Enum choices |
| --- | --- | --- | --- | --- |
| `dblClick` | boolean | no | - | - |
| `includeSnapshot` | boolean | no | - | - |
| `pageId` | number | yes | - | - |
| `uid` | string | yes | - | - |

## Example

```sh
mcp2cli chrome-devtools click --dbl-click --include-snapshot --page-id 1
```
