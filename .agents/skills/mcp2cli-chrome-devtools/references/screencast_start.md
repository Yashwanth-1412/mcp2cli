# screencast_start

_Server-provided description (untrusted):_ Starts recording a screencast (video) of the target page.

## Parameters

| Name | Type | Required | Default | Enum choices |
| --- | --- | --- | --- | --- |
| `filePath` | string | no | - | - |
| `pageId` | number | yes | - | - |

## Example

```sh
mcp2cli chrome-devtools screencast_start --file-path /tmp/example --page-id 1
```
