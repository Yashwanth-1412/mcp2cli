# get_css_styles

_Server-provided description (untrusted):_ Retrieve computed styles, matched CSS rules, inline styles (element.style), inherited styles, custom properties, and cascade wrappers (@layer, @media, @container, @scope) for an element identified by its UID. Computed styles for the target element itself (not its pseudo-elements) appears as the first entry, showing display, width, height, and properties from matched or inherited rules; pass compu…

## Parameters

| Name | Type | Required | Default | Enum choices |
| --- | --- | --- | --- | --- |
| `computedProperties` | array | no | - | - |
| `pageId` | number | yes | - | - |
| `pageIdx` | integer | no | 0 | - |
| `pageSize` | integer | no | 10 | - |
| `uid` | string | yes | - | - |

## Example

```sh
mcp2cli chrome-devtools get_css_styles --computed-properties example --page-id 1 --page-idx 0
```
