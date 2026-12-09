# navigate_page

_Server-provided description (untrusted):_ Go to a URL, or back, forward, or reload. Use project URL if not specified otherwise.

## Parameters

| Name | Type | Required | Default | Enum choices |
| --- | --- | --- | --- | --- |
| `handleBeforeUnload` | string | no | - | accept, dismiss |
| `ignoreCache` | boolean | no | - | - |
| `initScript` | string | no | - | - |
| `pageId` | number | yes | - | - |
| `timeout` | integer | no | - | - |
| `type` | string | no | - | url, back, forward, reload |
| `url` | string | no | - | - |

## Example

```sh
mcp2cli chrome-devtools navigate_page --handle-before-unload accept --ignore-cache --init-script example
```
