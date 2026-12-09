# set_logpoints

_Server-provided description (untrusted):_ Set the complete set of logpoints of the selected page: logpoints not in the list are removed, new ones are added, and an empty list removes all. A logpoint logs expressions to the console every time a line executes, without pausing or changing the source, like logpoints in the DevTools Sources panel. Locations are script URLs or original source files resolved through source maps (not available w…

## Parameters

| Name | Type | Required | Default | Enum choices |
| --- | --- | --- | --- | --- |
| `logpoints` | array | yes | - | - |
| `pageId` | number | yes | - | - |

## Example

```sh
mcp2cli chrome-devtools set_logpoints --logpoints example --page-id 1
```
