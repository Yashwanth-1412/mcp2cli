# performance_stop_trace

_Server-provided description (untrusted):_ Stop the active performance trace recording on the target webpage.

## Parameters

| Name | Type | Required | Default | Enum choices |
| --- | --- | --- | --- | --- |
| `filePath` | string | no | - | - |
| `pageId` | number | yes | - | - |

## Example

```sh
mcp2cli chrome-devtools performance_stop_trace --file-path /tmp/example --page-id 1
```
