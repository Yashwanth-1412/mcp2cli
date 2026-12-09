# list_console_messages

_Server-provided description (untrusted):_ List all console messages for the target page since the last navigation.

## Parameters

| Name | Type | Required | Default | Enum choices |
| --- | --- | --- | --- | --- |
| `includePreservedMessages` | boolean | no | false | - |
| `includeStackTraces` | boolean | no | false | - |
| `pageId` | number | yes | - | - |
| `pageIdx` | integer | no | - | - |
| `pageSize` | integer | no | - | - |
| `types` | array | no | - | - |

## Example

```sh
mcp2cli chrome-devtools list_console_messages --include-preserved-messages --include-stack-traces --page-id 1
```
