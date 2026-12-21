# Changelog

This project follows [Semantic Versioning](https://semver.org/). See the [compatibility policy](docs/compatibility.md) for what counts as a breaking change.

## 1.1.0 (unreleased)

### Added

- `swarm_validate_plan` checks a plan without installing it and reports every problem at once.
- `failure_reason`, `top_issues` and `checkpoint_path` in autonomous results. `swarm_status` also reports the reason and checkpoint name, and `swarm_job_status` reports a short summary without model text.
- `npm run smoke` and a manual **Provider smoke** workflow run one capped autonomous mission per configured provider.
- A changelog and a compatibility policy.

### Changed

- **New autonomous runs now write a checkpoint by default**, named `auto-<time>-<id>.json`. Pass `checkpoint: false` to opt out. The server never deletes these files.
- Plan errors name the field path, and `integration_order` errors list the missing, unknown and repeated teams.
- The version reported over MCP comes from `package.json`.

### Fixed

- When a team lead dispatched more tasks than matching specialists, every extra task went to the first specialist. Extra tasks now go to the least-loaded match.
- The README no longer says there is no worker isolation. The HTTP gateway runs each session in its own process.

## 1.0.0

Everything before the changelog started: lifecycle tools, the autonomous runtime, checkpoints, background jobs and the loopback HTTP gateway.
