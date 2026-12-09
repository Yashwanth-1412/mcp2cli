# upload_file

_Server-provided description (untrusted):_ Upload a file through a provided element.

## Parameters

| Name | Type | Required | Default | Enum choices |
| --- | --- | --- | --- | --- |
| `filePaths` | array | yes | - | - |
| `includeSnapshot` | boolean | no | - | - |
| `pageId` | number | yes | - | - |
| `uid` | string | yes | - | - |

## Example

```sh
mcp2cli chrome-devtools upload_file --file-paths example --include-snapshot --page-id 1
```
