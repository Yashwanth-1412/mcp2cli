# get_devtools_comments

_Server-provided description (untrusted):_ Retrieve user comments from the DevTools window for the page. If no comment is pending, waits up to timeout ms for the user to send one, then returns. Call it again to keep waiting.

## Parameters

| Name | Type | Required | Default | Enum choices |
| --- | --- | --- | --- | --- |
| `includeTransmitted` | boolean | no | - | - |
| `pageId` | number | yes | - | - |
| `timeout` | integer | no | - | - |

## Example

```sh
mcp2cli chrome-devtools get_devtools_comments --include-transmitted --page-id 1 --timeout 1
```
