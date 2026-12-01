<p align="center"><img src="public/xiao-a-avatar.webp" width="88" alt=""></p>
<h1 align="center">Alpha</h1>
<p align="center">A local workspace for AI agents and visual workflows.</p>

## Quick start

Install Node.js 22.13 or later, then run these commands from the project root.

```sh
npm install
npm run dev
```

1. Open the [local workspace](http://127.0.0.1:5566) and check **Providers**. Alpha can import model settings from Codex, Claude Code, and Claude Desktop. You can also add an API key manually.
2. Choose a project folder and ask the agent a question, such as “How do I run this project?”
3. To try a multi-agent task, open **Workflows**, select the built-in coding workflow, and click **Run workflow**. Follow the handoffs from planning through implementation and review in the run history.

## Project agents

List your project agents, then use an ID from the list to inspect its latest result and Git status.

```sh
npm run alpha -- agents
npm run alpha -- agent <id> --git --json
```

## Development

| Command | Purpose |
| --- | --- |
| `npm test` | Run the test suite |
| `npm run build` | Type-check and build the web app |
| `npm run desktop` | Open the Electron app while the dev server is running |
| `npm run desktop:mac` | Build a macOS `.dmg` on a Mac |
| `npm run desktop:win` | Build a Windows installer on Windows |

Desktop installers are written to `output/desktop/`. The web and desktop apps share local data in `~/.alpha`.
