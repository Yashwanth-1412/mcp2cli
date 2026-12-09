# list_network_requests

_Server-provided description (untrusted):_ Lists the most recent requests for the target page since the last navigation.

## Parameters

| Name | Type | Required | Default | Enum choices |
| --- | --- | --- | --- | --- |
| `includePreservedRequests` | boolean | no | false | - |
| `pageId` | number | yes | - | - |
| `pageIdx` | integer | no | - | - |
| `pageSize` | integer | no | - | - |
| `resourceTypes` | array | no | - | - |

## Example

```sh
mcp2cli chrome-devtools list_network_requests --include-preserved-requests --page-id 1 --page-idx 1
```
