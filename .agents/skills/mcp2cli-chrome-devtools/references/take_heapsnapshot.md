# take_heapsnapshot

_Server-provided description (untrusted):_ Capture a heap snapshot of the target page. Use to analyze the memory distribution of JavaScript objects and debug memory leaks.

## Parameters

| Name | Type | Required | Default | Enum choices |
| --- | --- | --- | --- | --- |
| `filePath` | string | yes | - | - |
| `pageId` | number | yes | - | - |

## Example

```sh
mcp2cli chrome-devtools take_heapsnapshot --file-path /tmp/example --page-id 1
```
