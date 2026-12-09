# reveal_in_devtools

_Server-provided description (untrusted):_ Navigate DevTools to a specified panel and highlight a target DOM node or network request. The parameters uid and reqid are mutually exclusive.

## Parameters

| Name | Type | Required | Default | Enum choices |
| --- | --- | --- | --- | --- |
| `pageId` | number | yes | - | - |
| `panelName` | string | no | - | - |
| `reqid` | number | no | - | - |
| `uid` | string | no | - | - |

## Example

```sh
mcp2cli chrome-devtools reveal_in_devtools --page-id 1 --panel-name example --reqid 1
```
