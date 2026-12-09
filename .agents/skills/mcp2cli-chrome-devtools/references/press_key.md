# press_key

_Server-provided description (untrusted):_ Press a key or key combination. Use this when other input methods like fill() cannot be used (e.g., keyboard shortcuts, navigation keys, or special key combinations). Note: On macOS, native <select> elements cannot be operated with ArrowDown/Enter via press_key; use fill() on the combobox or click() on the option instead.

## Parameters

| Name | Type | Required | Default | Enum choices |
| --- | --- | --- | --- | --- |
| `includeSnapshot` | boolean | no | - | - |
| `key` | string | yes | - | - |
| `pageId` | number | yes | - | - |

## Example

```sh
mcp2cli chrome-devtools press_key --include-snapshot --key example --page-id 1
```
