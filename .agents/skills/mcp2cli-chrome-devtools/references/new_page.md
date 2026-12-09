# new_page

_Server-provided description (untrusted):_ Open a new tab and load a URL. Use project URL if not specified otherwise.

## Parameters

| Name | Type | Required | Default | Enum choices |
| --- | --- | --- | --- | --- |
| `background` | boolean | no | - | - |
| `isolatedContext` | string | no | - | - |
| `timeout` | integer | no | - | - |
| `url` | string | yes | - | - |

## Example

```sh
mcp2cli chrome-devtools new_page --background --isolated-context example --timeout 1
```
