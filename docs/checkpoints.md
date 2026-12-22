# Checkpoint storage and recovery

Pass the same relative JSON path to `swarm_resume` that you gave the run, for example `run.json`. The server resolves it inside the checkpoint directory and takes the existing local owner lock before reading. Resume validates the reconstructed swarm, restores accounting and applies the usual interrupted-task consent rules. A rejected resume leaves the files alone and restores any previous local owner.

## Moving a checkpoint

- Compact and pretty-printed single-file snapshots still load. A new base below 32 KiB stays a standalone snapshot. Final saves and autonomous pauses also publish standalone schema 2 JSON, ready for the viewer.
- A large active checkpoint uses a schema 3 JSON envelope containing a random generation and a schema 2 state. The matching file is `run.json.journal-<generation>`. An open manual run can still need its journal after all tasks are accepted, until merge or termination.
- Stop the writer before copying. Keep both files together with the same names and exact bytes. Do not copy the lock. A missing JSON file, missing required journal or mismatched pair prevents recovery. A journal alone cannot restore the swarm. A schema 2 server rejects the envelope because its required fields are nested. The viewer cannot follow journal updates.
- Treat all files as private project data. Checksums detect damage and ordering errors. They do not authenticate a writer or detect rollback to a valid earlier prefix. Use a trusted, local checkpoint directory.

## Commit boundaries

Each save builds a detached tree during secret redaction and compares it to the last committed tree. This catches edits to existing entries, including mailbox receipts. The writer needs no mutation notifications. A journal frame contains a 64-character SHA-256 digest, JSON `[sequence, changes]` and a newline. Changes are `[path, value]` for assignment and `[path]` for deletion. Paths are arrays of own keys. Replay rejects prototype traversal.

1. The header is the SHA-256 hex digest of the exact base bytes plus a newline delimiter. Each frame hashes the previous hex digest followed by the current JSON bytes. Sequence numbers start at one. The writer appends and fsyncs before returning, including before specialist calls. Recovery ignores an unterminated tail and rejects invalid complete frames. After a failed append or successful resume, the next save publishes a fresh base.
2. Before a frame would grow the journal beyond four times the base size, the writer creates and fsyncs a new generation's header, then writes and fsyncs a temporary base. Both files use exclusive creation with mode 0600. Until atomic rename, the previous pair remains authoritative. Standalone saves skip the new header.
3. Rename publishes the entire new state. Only then can the writer remove the previous journal. A crash can leave unreferenced generations, which recovery ignores. Directory entries are synced on non-Windows hosts. Windows relies on file fsync and the same local atomic rename behavior as previous snapshots. Process crash tests do not simulate hardware power loss.

## Mock benchmark

Run `npm run bench:efficiency -- --large`. Counts include base writes, headers and frames, excluding lock bookkeeping. The ceiling is 140,000 bytes per task. Wall time is illustrative and varies by host.

| Tasks | Previous bytes | Journal bytes | Previous ms | Journal ms |
| ---: | ---: | ---: | ---: | ---: |
| 46 | 89,853,712 | 4,150,687 | 849 | 575 |
| 400 | 4,317,215,978 | 36,114,303 | 20,023 | 16,241 |
