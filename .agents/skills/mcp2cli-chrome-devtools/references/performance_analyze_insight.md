# performance_analyze_insight

_Server-provided description (untrusted):_ Provides more detailed information on a specific Performance Insight of an insight set that was highlighted in the results of a trace recording.

## Parameters

| Name | Type | Required | Default | Enum choices |
| --- | --- | --- | --- | --- |
| `insightName` | string | yes | - | - |
| `insightSetId` | string | yes | - | - |
| `pageId` | number | yes | - | - |

## Example

```sh
mcp2cli chrome-devtools performance_analyze_insight --insight-name example --insight-set-id example --page-id 1
```
