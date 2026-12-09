# wait_for

_Server-provided description (untrusted):_ Wait for the specified text to appear on the selected page. By default, hidden text is also matched. Set visible to true to wait until the matched text is visible.

## Parameters

| Name | Type | Required | Default | Enum choices |
| --- | --- | --- | --- | --- |
| `pageId` | number | yes | - | - |
| `text` | array | yes | - | - |
| `timeout` | integer | no | - | - |
| `visible` | boolean | no | false | - |

## Example

```sh
mcp2cli chrome-devtools wait_for --page-id 1 --text example --timeout 1
```
