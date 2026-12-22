# Compatibility policy

The version in `package.json` covers the MCP surface: tool names, tool inputs, documented result fields, resource URIs, prompts and checkpoint files.

| Change | Release |
|---|---|
| Remove or rename a tool, input, documented result field or resource | Major |
| Make an optional input required, or reject input that was documented as valid | Major |
| Change a default so that a run delivers less or spends more | Major |
| Add a tool, optional input, result field, resource or event type | Minor |
| Change a default in another way | Minor, listed under **Changed** in the changelog |
| Fix behavior that contradicted the documentation | Patch |

Clients should ignore result fields they don't recognize. Error text and the wording of notes can change in any release. Use `status` fields to make decisions.

**Deprecation.** A tool or field scheduled for removal is marked deprecated in its description and the changelog for at least one minor release first.

**Checkpoints.** A release reads checkpoints written by earlier releases with the same major version. It refuses unsupported newer versions. [Journaled checkpoints](checkpoints.md) use a schema 3 envelope while active. A schema 2 server rejects the envelope because it lacks the required top-level swarm fields. Paused and finished snapshots remain schema 2.

**Provider destinations.** Registration, initialization and checkpoint recovery enforce the running server's credential approvals, even when validation pings are disabled. Before resuming an older run with a custom provider, [approve its origin and key name](../README.md#approve-a-custom-provider).

**Limits and schema patterns.** Recovery applies the [current ceilings and RE2 syntax](../README.md#limits-and-retention) to older checkpoints too. Back up a rejected checkpoint before adjusting incompatible settings. Use a custom profile ID for tool registration. Save a checkpoint for access beyond the 128 finished swarms retained in memory.

**Library imports.** Files under `dist/` other than the CLI are internal and can change in any release.

## Release steps

1. Move the unreleased entries in `CHANGELOG.md` under a dated version. Set the same version in `package.json` and `package-lock.json`.
2. Merge to `main` with CI passing. Run the **Provider smoke** workflow if provider keys are available.
3. Tag the merge commit `vX.Y.Z` and publish a GitHub release with the changelog section.
