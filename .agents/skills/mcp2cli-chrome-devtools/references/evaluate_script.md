# evaluate_script

_Server-provided description (untrusted):_ Evaluate JavaScript inside the target page. The source can be provided inline or loaded from a local file. Returns the response as JSON, so returned values have to be JSON-serializable.

## Parameters

| Name | Type | Required | Default | Enum choices |
| --- | --- | --- | --- | --- |
| `args` | array | no | - | - |
| `dialogAction` | string | no | - | - |
| `filePath` | string | no | - | - |
| `format` | string | no | - | function, script |
| `function` | string | no | - | - |
| `pageId` | number | yes | - | - |
| `sourcePath` | string | no | - | - |
| `waitForStableDom` | boolean | no | - | - |

## Example

```sh
mcp2cli chrome-devtools evaluate_script --args example --dialog-action example --file-path /tmp/example
```
