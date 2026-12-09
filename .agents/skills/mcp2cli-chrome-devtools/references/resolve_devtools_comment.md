# resolve_devtools_comment

_Server-provided description (untrusted):_ Append an agent reply to a DevTools comment thread and mark it as resolved.

## Parameters

| Name | Type | Required | Default | Enum choices |
| --- | --- | --- | --- | --- |
| `pageId` | number | yes | - | - |
| `replyText` | string | no | - | - |
| `threadId` | string | yes | - | - |

## Example

```sh
mcp2cli chrome-devtools resolve_devtools_comment --page-id 1 --reply-text example --thread-id example
```
