# Verified human approvals

Run `building-blocks approver init` in a trusted terminal. From a source checkout, use `node dist/index.js` in place of `building-blocks`, here and below. Choose a long, unique passphrase of at least 12 characters. The command asks twice and hides your input. It saves an encrypted Ed25519 key in `~/.building-blocks-approver`. Use `--key <file>` on both commands to choose another path. Existing files are never overwritten.

Copy the printed `BUILDING_BLOCKS_APPROVERS` line into the MCP server environment. Replace `operator` with a short name. For several keys, join the `name:publicKey` entries with commas and no spaces. Restart the server. Invalid settings stop startup. Leave the variable unset to keep the original caller-reported decisions.

## Review a request

1. Find `approval_request` in the paused run's gate results. A blocked manual merge gives the path in its error.
2. Run `building-blocks approve "<request file>"` yourself. Check the work, check results, swarm ID, gate and expiry. The work comes first and the decision last. Control characters and non-Latin text appear as codes.
3. Type `approve` or `reject`, then enter your passphrase. Give the caller only the last JSON line.
4. Put that object in `human_gate_results` when continuing the swarm or in `gate_results` when retrying `swarm_merge`. Include all required manual decisions together.

The [HTTP gateway](gateway.md) passes the keys to every session.

The server verifies the signature against its current keys, including on resume. A verified decision records `human_verified`, the configured name, key fingerprint and signing time. A rejection still fails. A required check must also pass. The existing minimum trust rules apply.

## Limits

The signature protects the human gates a swarm has. It doesn't add any. Whoever starts a swarm chooses its profile and gates, so check that the gate you expect is in the result.

Requests expire after 24 hours. A change to accepted work, gate definition or recorded check results requires a new signature. Check output and times may vary between runs, so they are neither shown nor signed. A signature covers the recorded artifacts and evidence. It does not lock the files in a workspace. Look at the real files or diff before you approve. Protect the checkpoint directory. Request files contain work, with recognized secrets removed, and stay there until you delete them. A finished run keeps an approval that was signed in time.

You can't take back a signed approval by signing a rejection later, because the caller chooses which one to send. A signature proves access to a key. It cannot prove who typed the passphrase. A program running as the same OS user could change the server configuration, replace the program or watch the keyboard. For strong protection, keep the key, signing terminal and server configuration out of the agents' reach. Protect the plan and checkpoint too. The signature does not authenticate the whole checkpoint or prevent rollback.
