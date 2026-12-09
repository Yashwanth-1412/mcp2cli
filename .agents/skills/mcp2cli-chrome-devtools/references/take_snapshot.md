# take_snapshot

_Server-provided description (untrusted):_ Take a text snapshot of the target page based on the a11y tree. The snapshot lists page elements along with a unique identifier (uid). Always use the latest snapshot. Prefer taking a snapshot over taking a screenshot. The snapshot indicates the element selected in the DevTools Elements panel (if any).

## Parameters

| Name | Type | Required | Default | Enum choices |
| --- | --- | --- | --- | --- |
| `filePath` | string | no | - | - |
| `pageId` | number | yes | - | - |
| `selector` | string | no | - | - |
| `verbose` | boolean | no | - | - |

## Example

```sh
mcp2cli chrome-devtools take_snapshot --file-path /tmp/example --page-id 1 --selector example
```
