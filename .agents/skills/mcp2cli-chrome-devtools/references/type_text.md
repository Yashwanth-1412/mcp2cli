# type_text

_Server-provided description (untrusted):_ Type text using keyboard into a previously focused input

## Parameters

| Name | Type | Required | Default | Enum choices |
| --- | --- | --- | --- | --- |
| `pageId` | number | yes | - | - |
| `submitKey` | string | no | - | - |
| `text` | string | yes | - | - |

## Example

```sh
mcp2cli chrome-devtools type_text --page-id 1 --submit-key example --text example
```
