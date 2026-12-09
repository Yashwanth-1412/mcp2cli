# emulate

_Server-provided description (untrusted):_ Emulates various features on the target page. Each call replaces all emulation settings (except extraHttpHeaders), so pass all desired settings in a single call.

## Parameters

| Name | Type | Required | Default | Enum choices |
| --- | --- | --- | --- | --- |
| `colorScheme` | string | no | - | dark, light, auto |
| `cpuThrottlingRate` | number | no | - | - |
| `extraHttpHeaders` | string | no | - | - |
| `forcedColors` | string | no | - | active, none, auto |
| `geolocation` | string | no | - | - |
| `networkConditions` | string | no | - | Offline, Slow 3G, Fast 3G, Slow 4G, Fast 4G |
| `pageId` | number | yes | - | - |
| `prefersContrast` | string | no | - | more, less, custom, no-preference, auto |
| `prefersReducedMotion` | string | no | - | reduce, no-preference, auto |
| `userAgent` | string | no | - | - |
| `viewport` | string | no | - | - |

## Example

```sh
mcp2cli chrome-devtools emulate --color-scheme dark --cpu-throttling-rate 1 --extra-http-headers example
```
