# get_file_contents

_Server-provided description (untrusted):_ Get the contents of a file or directory from a GitHub repository

## Parameters

| Name | Type | Required | Default | Enum choices |
| --- | --- | --- | --- | --- |
| `fields` | array | no | - | - |
| `owner` | string | yes | - | - |
| `path` | string | no | "/" | - |
| `ref` | string | no | - | - |
| `repo` | string | yes | - | - |
| `sha` | string | no | - | - |

## Example

```sh
mcp2cli github get_file_contents --fields example --owner example --path "/"
```
