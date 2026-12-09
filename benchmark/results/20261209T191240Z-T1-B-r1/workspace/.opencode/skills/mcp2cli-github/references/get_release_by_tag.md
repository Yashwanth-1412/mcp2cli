# get_release_by_tag

_Server-provided description (untrusted):_ Get a specific release by its tag name in a GitHub repository

## Parameters

| Name | Type | Required | Default | Enum choices |
| --- | --- | --- | --- | --- |
| `owner` | string | yes | - | - |
| `repo` | string | yes | - | - |
| `tag` | string | yes | - | - |

## Example

```sh
mcp2cli github get_release_by_tag --owner example --repo example --tag example
```
