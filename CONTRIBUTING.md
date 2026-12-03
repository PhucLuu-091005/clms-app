# Contributing

- Branch from `main`. Name the branch `feat/CM-<n>-slug`, for example `feat/CM-10-monorepo`.
- Write the test first, then the code.
- Open a pull request and fill in the template.
- Post a review (comment or approval) on the pull request before the merge to `main`. The single account cannot approve its own pull request.
- CI must be green before the merge.
- Do not import across `checkers/a`, `checkers/b`, `checkers/c` and `watchdog`. Do not import `server`, `worker` or `shared` from them. `npm test` enforces this.
