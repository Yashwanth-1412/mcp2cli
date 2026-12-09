# select_page

_Server-provided description (untrusted):_ Select a page as a context for future tool calls.

## Parameters

| Name | Type | Required | Default | Enum choices |
| --- | --- | --- | --- | --- |
| `bringToFront` | boolean | no | - | - |
| `pageId` | number | yes | - | - |

## Example

```sh
mcp2cli chrome-devtools select_page --bring-to-front --page-id 1
```
