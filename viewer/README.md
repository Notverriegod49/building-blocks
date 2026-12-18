# Swarm viewer

Open [index.html](index.html) directly in Edge or Chrome. The self-contained viewer runs locally and starts with a looping, fictional XL Kira production demo covering 10 leads and 40 specialists under one orchestrator. Use the run menu to switch to the smaller demo. All demo assignments and messages are illustrative.

### Follow a run

1. Include `"checkpoint_path": "kira.json"` in the Building Blocks MCP `swarm_init` arguments. Relative paths resolve inside the server working directory's `.building-blocks-checkpoints` folder or `BUILDING_BLOCKS_CHECKPOINT_DIR`.
2. Click **Open run** and select the JSON file. **Following** checks for changes every 1.5 seconds. Browsers without the File System Access picker load a **Snapshot**. Reopen the file to refresh a snapshot.
3. The viewer sees only saved coordinator state. A provider call may finish between checkpoint writes. Inherited host models appear as host when their identities are unavailable. Protect checkpoints as project data.

**Work** shows the project brief, team mandates and current or last recorded specialist assignments. Counts represent specialists, not tasks. Choose a team heading to focus its nodes, or use **Graph** for the full hierarchy. Large checkpoints open in Work view by default. The XL simulation changes a task state every six seconds and cycles approved assignments into another pass.

Drag nodes to rearrange them, drag the background to pan, and scroll to zoom. Click the agent count to find a team, agent, model or provider. Select a node for its tasks and activity. Select an activity row to pause updates and trace its direction. Resume with Play. Pausing affects the viewer only. Fit frames the graph and Reset restores the original positions.

### Development

Run `npm ci`, then `npm run build` after editing the source. Run `npm test` for graph tests and `node ui-test.js` for the Edge smoke test. Optionally pass a spawned swarm checkpoint path to the smoke test. Set `BROWSER_CHANNEL=chrome` for Chrome.
