# get_console_message

_Server-provided description (untrusted):_ Gets a console message by its ID. You can get all messages by calling list_console_messages.

## Parameters

| Name | Type | Required | Default | Enum choices |
| --- | --- | --- | --- | --- |
| `msgid` | number | yes | - | - |
| `pageId` | number | yes | - | - |

## Example

```sh
mcp2cli chrome-devtools get_console_message --msgid 1 --page-id 1
```
