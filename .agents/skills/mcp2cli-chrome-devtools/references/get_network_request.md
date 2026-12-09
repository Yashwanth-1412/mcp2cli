# get_network_request

_Server-provided description (untrusted):_ Gets a network request by an optional reqid, if omitted returns the currently selected request in the DevTools Network panel. Useful for inspecting request headers (including 'Cookie') and response headers (including 'Set-Cookie' and directives).

## Parameters

| Name | Type | Required | Default | Enum choices |
| --- | --- | --- | --- | --- |
| `pageId` | number | yes | - | - |
| `reqid` | number | no | - | - |
| `requestFilePath` | string | no | - | - |
| `responseFilePath` | string | no | - | - |

## Example

```sh
mcp2cli chrome-devtools get_network_request --page-id 1 --reqid 1 --request-file-path /tmp/example
```
