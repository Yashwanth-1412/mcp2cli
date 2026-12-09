# lighthouse_audit

_Server-provided description (untrusted):_ Get Lighthouse scores, failing audits, and the DOM nodes they flag for accessibility, SEO, best practices, and agentic browsing. Full reports are saved to disk. This excludes performance. For performance audits, run performance_start_trace

## Parameters

| Name | Type | Required | Default | Enum choices |
| --- | --- | --- | --- | --- |
| `device` | string | no | "desktop" | desktop, mobile |
| `mode` | string | no | "navigation" | navigation, snapshot |
| `outputDirPath` | string | no | - | - |
| `pageId` | number | yes | - | - |

## Example

```sh
mcp2cli chrome-devtools lighthouse_audit --device desktop --mode navigation --output-dir-path /tmp/example
```
