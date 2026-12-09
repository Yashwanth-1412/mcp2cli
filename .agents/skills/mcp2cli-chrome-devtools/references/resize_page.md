# resize_page

_Server-provided description (untrusted):_ Requests the specified page dimensions. Chrome may enforce a minimum window size, so the resulting page dimensions can differ from the requested values.

## Parameters

| Name | Type | Required | Default | Enum choices |
| --- | --- | --- | --- | --- |
| `height` | integer | yes | - | - |
| `pageId` | number | yes | - | - |
| `width` | integer | yes | - | - |

## Example

```sh
mcp2cli chrome-devtools resize_page --height 1 --page-id 1 --width 1
```
