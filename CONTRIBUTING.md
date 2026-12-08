# Contributing to virama

Thank you for helping. This page says how to report a problem, propose a change and get it merged.

## Reporting a problem or an idea

Open an issue with the bug report or feature request template. Say what you did, what you expected and what happened. For a security problem, use the repository's private vulnerability reporting (the Security tab), not a public issue.

## Making a change

1. Fork the repository and make a branch.
2. Install without running scripts: `npm install --ignore-scripts`.
3. Make one change per pull request, and add or update a test for it.
4. Run `npm test` and make sure it passes.
5. Add a changeset (below), then open the pull request.

## Changesets

Every change that users can see needs one file in `.changeset/`, named in kebab case, for example `.changeset/adds-retry-option.md`:

```
---
package: virama
bump: patch
---
One line for users, up to 200 characters.
```

The bump is `patch`, `minor` or `major`. Before 1.0 a breaking change needs a `minor` and an addition a `patch`; from 1.0 a breaking change needs a `major` and an addition a `minor`. Do not edit the `version` field yourself: the release step applies the changeset.

## Dependencies

Dependencies are pinned to exact versions and the lockfile is committed. Please keep new dependencies to a minimum and say why each is needed.

## Conduct

Be kind and assume good faith. Maintainers may close issues and pull requests that are abusive or off topic.
