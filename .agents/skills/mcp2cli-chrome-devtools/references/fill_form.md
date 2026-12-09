# fill_form

_Server-provided description (untrusted):_ Fill out multiple form elements (inputs, selects, checkboxes, radios) at once. ALWAYS prefer this tool over multiple individual 'fill' or 'click' calls when interacting with forms. It is significantly faster, more reliable, and reduces turn count. Example: Fill username, password, and check "Remember Me" in one call.

## Parameters

| Name | Type | Required | Default | Enum choices |
| --- | --- | --- | --- | --- |
| `elements` | array | yes | - | - |
| `includeSnapshot` | boolean | no | - | - |
| `pageId` | number | yes | - | - |

## Example

```sh
mcp2cli chrome-devtools fill_form --elements example --include-snapshot --page-id 1
```
