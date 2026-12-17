`affinidi whoami`
=================

Returns user's subject and projects from the current session, and its tokens with --json.

* [`affinidi whoami`](#affinidi-whoami)

## `affinidi whoami`

Returns user's subject and projects from the current session, and its tokens with --json.

```
USAGE
  $ affinidi whoami [--json] [--no-color] [--no-input]

GLOBAL FLAGS
  --json      Format output as json.
  --no-color  Disables color in the output. If you have trouble distinguishing colors, consider using this flag.
  --no-input  Disables all the interactive prompts

DESCRIPTION
  Returns user's subject and projects from the current session, and its tokens with --json.

  The session ID, access token and project-scoped token are returned only with --json.

EXAMPLES
  $ affinidi whoami

  $ affinidi whoami --json
```

_See code: [src/commands/whoami.ts](https://github.com/affinidi/affinidi-cli/blob/v2.13.0/src/commands/whoami.ts)_
