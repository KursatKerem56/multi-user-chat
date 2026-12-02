# Contributing

## Tech stack

- **Node.js 22 or newer** (developed on Node 24 LTS), ES modules (`"type": "module"`).
- Networking uses only Node's built-in `node:net` module. The assignment requires us to write the core chat functionality ourselves, so no chat or messaging frameworks (Socket.IO, ws, MQTT, …) may be used for the server, client or protocol.
- Tests use Node's built-in test runner (`node:test` + `node:assert`); no test framework is needed.
- Dev tools: ESLint (linting) and Prettier (formatting).

Any library you add must be justified in the PR and listed in the report (§7, issue #38), together with any AI-assisted tools you used.

## Repository layout

| Folder      | Contents                                                          |
| ----------- | ----------------------------------------------------------------- |
| `server/`   | Chat server (`server/index.js` is the entry point)                |
| `client/`   | Command-line chat client (`client/index.js` is the entry point)   |
| `common/`   | Code shared by server and client: protocol, framing codec, config |
| `tests/`    | Unit and integration tests (`*.test.js`)                          |
| `tools/`    | Load generator, malformed-frame sender and other helper scripts   |
| `docs/`     | `PROTOCOL.md`, `DESIGN.md`, diagrams, the report                  |
| `evidence/` | Test evidence: logs, CSVs, graphs, screenshots, packet captures   |

## Getting started

```sh
git clone https://github.com/KursatKerem56/multi-user-chat.git
cd multi-user-chat
npm install
npm run server -- --port 5050
npm run client -- --host 127.0.0.1 --port 5050
```

## Workflow

1. **Pick an issue** assigned to you. Every change belongs to an issue.
2. **Create a branch** from an up-to-date `main`:
   `feature/<issue-number>-<short-name>`, e.g. `feature/7-username-registration`.
   Use `fix/…` for bug fixes and `docs/…` for documentation-only changes.
3. **Commit** in small steps. Start the message with the issue number:
   `#7: reject duplicate usernames`.
4. **Before pushing**, run `npm run check` (lint + format check + tests) and make sure it passes.
5. **Open a pull request** into `main`. Put `Closes #<issue>` in the description so the issue closes on merge, and describe how you tested the change.
6. **CI must pass.** GitHub Actions ([`.github/workflows/ci.yml`](.github/workflows/ci.yml)) runs `npm ci`, lint, the format check and the tests on Node 22 and 24 for every PR and every push to `main`. If it fails, open the run from the PR's "Checks" tab, fix it locally with `npm run check`, and push again.
7. **At least one teammate reviews** the PR before it is merged. The author merges after approval.
8. Never push directly to `main`. Branch protection enforces steps 6 and 7.

## Code style

- Prettier decides formatting (`npm run format` fixes it). Settings: 2 spaces, single quotes, 100-column lines, trailing commas, LF line endings.
- ESLint must report no errors (`npm run lint`).
- Use `camelCase` for variables and functions, `PascalCase` for classes, `UPPER_SNAKE_CASE` for constants.
- Prefer `async`/`await` over nested callbacks. Handle `'error'` events on every socket.
- Keep protocol constants (message types, error codes, limits) in `common/` so server and client never disagree.

## Scripts

| Command                | What it does                                            |
| ---------------------- | ------------------------------------------------------- |
| `npm run server`       | Start the chat server                                   |
| `npm run client`       | Start the chat client                                   |
| `npm test`             | Run all tests                                           |
| `npm run lint`         | Lint with ESLint                                        |
| `npm run format`       | Format all files with Prettier                          |
| `npm run format:check` | Check formatting without changing                       |
| `npm run check`        | Lint + format check + tests                             |
| `npm run report`       | Build `docs/report.pdf` ([how](tools/report/README.md)) |
