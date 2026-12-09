# handle_dialog

_Server-provided description (untrusted):_ If a browser dialog was opened, use this command to handle it

## Parameters

| Name | Type | Required | Default | Enum choices |
| --- | --- | --- | --- | --- |
| `action` | string | yes | - | accept, dismiss |
| `pageId` | number | yes | - | - |
| `promptText` | string | no | - | - |

## Example

```sh
mcp2cli chrome-devtools handle_dialog --action accept --page-id 1 --prompt-text example
```
