# Checkpoint storage and recovery

Pass the same relative JSON path to `swarm_resume` that you gave the run, for example `run.json`. The server resolves it inside the checkpoint directory and takes the existing local owner lock before reading. Resume validates the reconstructed swarm, restores accounting and applies the usual interrupted-task consent rules. A rejected resume leaves the file alone and restores any previous local owner.

## File format

A checkpoint is always one file.

- Small, paused and finished checkpoints are a single JSON object. Older compact and pretty-printed checkpoints still resume.
- While a run is active and its state is at least 32 KiB, the first line is the full state as JSON. Each later line is one change record: a SHA-256 checksum, then `[sequence, changes]`. A change is `[path, value]` to set or `[path]` to delete.
- Each checksum covers the previous checksum and the record, starting from the hash of the first line. A record that is damaged, missing, reordered or taken from another file is refused.

You can copy the file at any moment, even mid-run, and resume the copy. Don't copy the `.lock` file. The [viewer](../viewer/README.md) follows a live run by replaying the same records. It checks their structure and order but not the checksums, which the server checks on resume.

Tools that expect one JSON value can't read a file with change records. That includes older server versions, which refuse it as invalid JSON. Pause or finish the run first, or resume it here.

Treat checkpoints as private project data. Checksums detect damage, not tampering by someone who can write to the directory.

## Crash safety

Every save finishes on disk before the run continues, including the one before each provider call.

1. **Append.** The writer compares the redacted state with the last saved one, appends the changes as one line and fsyncs. A crash can only leave an unfinished last line, which is ignored, so the previous save stands.
2. **New base.** When the records would exceed four times the size of the first line, the writer puts the full state in a temporary file, fsyncs it and renames it over the checkpoint. A crash leaves either the old file or the new one. Pausing, finishing and the first save after a resume work the same way.
3. **Doubt.** After a failed write, or if the file was edited, replaced or deleted during the run, the next save writes a new base and never appends.

On Windows, replacing the file fails while another program has it open, so the writer retries for about a second before the save fails. The rename itself relies on the file system as before, because directories can't be fsynced. Tests simulate a crash after every file operation, but not a power failure.

## Mock benchmark

Run `npm run bench:efficiency -- --large`. The table shows single reviews. Bytes include full states and change records, but not the lock file. The test ceiling is 140,000 bytes per task.

| Tasks | Written before | Written now |
| ---: | ---: | ---: |
| 46 | 89.9 MB | 4.9 MB |
| 400 | 4,317 MB | 42.2 MB |

Run time is about the same or slightly better. Saving is a small part of a real run, which mostly waits for models.
