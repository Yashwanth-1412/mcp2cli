# drag

_Server-provided description (untrusted):_ Drag an element onto another element

## Parameters

| Name | Type | Required | Default | Enum choices |
| --- | --- | --- | --- | --- |
| `from_uid` | string | yes | - | - |
| `includeSnapshot` | boolean | no | - | - |
| `pageId` | number | yes | - | - |
| `to_uid` | string | yes | - | - |

## Example

```sh
mcp2cli chrome-devtools drag --from-uid example --include-snapshot --page-id 1
```
