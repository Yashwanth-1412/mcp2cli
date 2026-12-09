# performance_start_trace

_Server-provided description (untrusted):_ Start a performance trace on the target webpage. Use to find frontend performance issues, Core Web Vitals (LCP, INP, CLS), and improve page load speed.

## Parameters

| Name | Type | Required | Default | Enum choices |
| --- | --- | --- | --- | --- |
| `autoStop` | boolean | no | true | - |
| `filePath` | string | no | - | - |
| `ignoreCache` | boolean | no | - | - |
| `pageId` | number | yes | - | - |
| `reload` | boolean | no | true | - |

## Example

```sh
mcp2cli chrome-devtools performance_start_trace --auto-stop --file-path /tmp/example --ignore-cache
```
