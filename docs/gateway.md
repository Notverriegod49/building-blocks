# Local MCP Streamable HTTP gateway

Run `node dist/index.js` for the default stdio transport. For local clients that require Streamable HTTP, build the server and start it with `--http`. The listener binds only to IPv4 loopback. There is no public bind option, TLS, OAuth discovery, or browser CORS support.

## Start a local session

PowerShell example for a development session in a trusted shell. This generates a fresh key without putting its value in command history. Configure your client using the same secret through its secure environment settings.

```powershell
npm.cmd run build
$key = node -p "require('node:crypto').randomBytes(32).toString('hex')"
$env:BUILDING_BLOCKS_HTTP_TOKENS = @{ studio = $key } | ConvertTo-Json -Compress
$env:BUILDING_BLOCKS_HTTP_PORT = "8787"
node dist/index.js --http
```

For regular use, inject the JSON tenant-to-token map into the server process from your secret manager. Use one distinct random bearer per tenant. Tenant names accept 1–64 ASCII letters, digits, underscores or hyphens. Use at least 32 random bytes encoded as hex. Empty configuration, short keys and reused token values prevent startup. Restart the gateway to rotate keys. Preserve tenant names to retain checkpoint access. Keep the full map private to the gateway.

Connect an MCP Streamable HTTP client to `http://127.0.0.1:8787/mcp`. Send `Authorization: Bearer <tenant-token>` on every request, including GET and DELETE. The SDK handles the server-issued MCP session ID. The gateway checks the exact Host and any Origin against this loopback address and port. Only the literal `/mcp` path works. Credentials in query strings are unsupported. Each bearer authorizes all actions within its tenant, including human-gate submissions. External `swarm_message` requests must use `from: "user"`. A token identifies a tenant, and cannot establish who personally approved a gate.

## Model access

Use a sampling-capable client that keeps the server-to-client event stream open, approves sampling requests, and controls provider credentials. For example, call `swarm_init` with these arguments.

```json
{
  "request": "Design a reporting API",
  "profile_hint": "software_project",
  "complexity": "S",
  "models": {},
  "model_bindings": {
    "tiers": { "orchestrator": "host", "team_lead": "host", "specialist": "host" }
  },
  "checkpoint_path": "reporting.json"
}
```

Only the inherit adapter is registered. Direct HTTP provider adapters, stdio configuration files, the gateway tenant map and ambient provider credentials are unavailable to session workers. The client decides which model receives prompts. Test with `node --import tsx --test tests/gateway.test.ts` for a local SDK sampling round trip without paid inference.

## Session lifetime and recovery

- Each session owns a separate Node worker, registry, swarms and job handles. The default maximum is 16 workers, 4 active sessions per tenant, 64 simultaneous requests per session and 1 MiB per JSON POST. A session ID used under a different tenant returns 404. Excess workers or requests return 429.
- Keep polling `swarm_job_status` while a background job runs. Sessions expire after 15 minutes without an incoming request, checked every 30 seconds. An open event stream alone does not refresh this timer. Terminate the SDK session explicitly with `terminateSession()` to release it promptly. Disconnecting the client alone can leave the session open until expiry.
- DELETE, expiry or gateway shutdown disconnects and stops the worker, including background jobs. An interrupted provider request may still be billed. Job handles cannot be reused on a new connection. Resume the last committed checkpoint in a fresh session under the same tenant using `swarm_resume` with the original filename. Reconcile interrupted work before consenting to a retry.
- Checkpoints live under `<BUILDING_BLOCKS_CHECKPOINT_DIR>/http/<SHA-256 of tenant name>/`, defaulting to `.building-blocks-checkpoints/http/` under the working directory. Use a simple filename like `reporting.json`. Directory components, device names and links are refused. Same-tenant sessions share this namespace and normal single-host checkpoint ownership rules apply.
- Use a dedicated private directory with restrictive OS permissions and provision storage limits separately. Workers run under the gateway OS identity. Process separation limits accidental state sharing and does not provide an OS sandbox against hostile local users. Keep the gateway on a trusted machine and avoid public port forwarding.
