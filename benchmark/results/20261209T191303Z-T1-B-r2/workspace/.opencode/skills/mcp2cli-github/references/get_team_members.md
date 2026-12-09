# get_team_members

_Server-provided description (untrusted):_ Get member usernames of a specific team in an organization. Limited to organizations accessible with current credentials

## Parameters

| Name | Type | Required | Default | Enum choices |
| --- | --- | --- | --- | --- |
| `org` | string | yes | - | - |
| `team_slug` | string | yes | - | - |

## Example

```sh
mcp2cli github get_team_members --org example --team-slug example
```
