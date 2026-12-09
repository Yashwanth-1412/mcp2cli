# take_screenshot

_Server-provided description (untrusted):_ Take a screenshot of the page or element.

## Parameters

| Name | Type | Required | Default | Enum choices |
| --- | --- | --- | --- | --- |
| `filePath` | string | no | - | - |
| `format` | string | no | "png" | png, jpeg, webp |
| `fullPage` | boolean | no | - | - |
| `omitBackground` | boolean | no | - | - |
| `pageId` | number | yes | - | - |
| `quality` | number | no | - | - |
| `uid` | string | no | - | - |

## Example

```sh
mcp2cli chrome-devtools take_screenshot --file-path /tmp/example --format png --full-page
```
