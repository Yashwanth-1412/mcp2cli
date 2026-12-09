# close_page

_Server-provided description (untrusted):_ Closes the page by its index. The last open page cannot be closed.

## Parameters

| Name | Type | Required | Default | Enum choices |
| --- | --- | --- | --- | --- |
| `pageId` | number | yes | - | - |

## Example

```sh
mcp2cli chrome-devtools close_page --page-id 1
```
