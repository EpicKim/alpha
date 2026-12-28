<p align="center"><img src="public/xiao-a-avatar.webp" width="88" alt=""></p>
<h1 align="center">Alpha</h1>
<p align="center">A local workspace for AI agents and visual workflows.</p>

## Quick start

From the project root, run `./start` on macOS or `./start.ps1` in Windows PowerShell. The launcher installs missing dependencies, starts the service on port 5566 and opens Alpha. The first launch needs internet access.

The launcher uses Node.js 22.13+ and npm if available. Otherwise it downloads and verifies a local Node.js runtime in `output/launcher/` without changing your system installation. To run just the web app with your own Node.js, use `npm ci` followed by `npm run dev`.

1. Open the [local workspace](http://127.0.0.1:5566) and check **Providers**. Alpha can import model settings from Codex, Claude Code, and Claude Desktop. You can also add an API key manually.
2. Choose a project folder and ask the agent a question, such as “How do I run this project?”
3. To try a multi-agent task, open **Workflows**, select the built-in coding workflow, and click **Run workflow**. Follow the handoffs from planning through implementation and review in the run history.

### Restart and continue a chat

The launcher accepts a chat ID and continues that chat after the service starts again. The current agent chat ID is also available to terminal commands as `ALPHA_CHAT_ID`.

```sh
./start <chat-id>
./start --chat-id <chat-id>
```

On Windows, use the equivalent `start.ps1` forms. The launcher runs the restart in a detached process so the terminal command that requested it can finish before the old service exits.

## Desktop control

Alpha runs Cua Driver in a separate process for each active desktop turn. Keep npm's optional dependencies enabled so the native library for your platform is installed. No Hermes installation or shared Cua daemon is required. On macOS, check **Settings → Permissions → Desktop control** for Accessibility and Screen Recording access.

Window access is approved per app. Input defaults to the background. An authorized window can be brought forward when needed without another approval. Read-only full-screen captures still require separate one-time approval. Text-only models use the accessibility tree without screenshots.

## Project agents

List your project agents, then use an ID from the list to inspect its latest result and Git status.

```sh
npm run alpha -- agents
npm run alpha -- agent <id> --git --json
```

View the configured model providers and their enabled models:

```sh
npm run alpha -- providers
npm run alpha -- provider <source> --json
npm run alpha -- provider <source> --key --json
```

Add `--key` only when the API key needs to be printed.

## Project layout

| Directory | Contents |
| --- | --- |
| `src/` | React UI and bundled images in `src/assets/` |
| `public/` | Static files copied directly into the web build |
| `server/` | Local API, agent runtime and colocated `*.test.ts` files |
| `shared/` | Types and logic shared by the UI and server |
| `bin/` | Alpha CLI |
| `electron/`, `scripts/` | Desktop entry point and platform helpers |
| `tests/` | Quick test entry point, browser checks and fixtures |
| `dist/` | Generated web app |
| `output/` | Local desktop builds, launcher logs and test artifacts |

## Development

| Command | Purpose |
| --- | --- |
| `npm test` | Run the fast local regression checks |
| `npm run test:all` | Run the complete server test suite |
| `npm run build` | Type-check and build the web app |
| `npm run desktop` | Open the Electron app while the dev server is running |
| `npm run desktop:native` | Compile the desktop control and overlay programs for the current platform |
| `npm run desktop:mac` | Build a macOS `.dmg` on a Mac |
| `npm run desktop:win` | Build a Windows installer on Windows |

The dev server builds and caches the desktop programs in `output/desktop-native/` at startup. Building them requires Xcode Command Line Tools on macOS or .NET Framework 4.x on Windows. Restart the server after editing the native sources. Packaged apps include both programs.

Desktop installers are written to `output/desktop/`. The web and desktop apps share local data in `~/.alpha`.
