# ChipGO Core

[Public API](src/index.mjs) · [Contracts](src/contracts/) · [Policies](src/policy/) · [Tests](tests/)

Core owns task-scoped state, design analysis, evaluation and policy. Consumers use `@chipgo/core`, `@chipgo/core/api`, `@chipgo/core/commands` and `@chipgo/core/policy/*`. Keep DSH session access, process control and desktop preferences in the calling module.

From the repository root, run `npm run test:core` to verify the package in an isolated installation and exercise the task API. Keep the standalone lock in sync with the workspace lock when changing production dependencies.
