# fill

_Server-provided description (untrusted):_ Type text into an input, text area or select an option from a <select> element.

## Parameters

| Name | Type | Required | Default | Enum choices |
| --- | --- | --- | --- | --- |
| `includeSnapshot` | boolean | no | - | - |
| `pageId` | number | yes | - | - |
| `uid` | string | yes | - | - |
| `value` | string | yes | - | - |

## Example

```sh
mcp2cli chrome-devtools fill --include-snapshot --page-id 1 --uid example
```
