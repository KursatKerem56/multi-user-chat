# 7. Contributions and resources

## 7.1 Contribution statement

The work was split into tasks, each with one owner who did it; Table 7.1 lists them by area. All code and documents were kept in one shared Git repository. Each change by the other members was approved by a second member, mostly the lead, before it was merged, and automated checks (lint, formatting and the whole test suite on Node.js 22 and 24) ran on every change from the first week. The repository (reference 4) keeps the full record of every task and review.

| Member               | Implementation                                                                                                                                                  | Tests and evidence                                                          | Documents and presentation                                        |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| Kürşat Kerem Çevlik  | Lead. Project structure and automated checks; framing codec; server: listener, request dispatch, cleanup after disconnects, closing connections that do not end | Reviewed most of the others' changes                                        | Protocol specification; concurrency model and server state design |
| Ziyad Alboghdady     | Server: username registration and duplicate rejection; rooms (join, leave, list); room messages; private messages; user list                                    | Connecting with an existing username                                        | Report §3                                                         |
| İsmail Kerem Erkul   | Client: connecting and registering, chat commands, sending while receiving, reporting a lost connection                                                         | Normal operation; error conditions                                          | Operational instructions (README); live demo                      |
| Ammar Al Baghajati   | Load generator                                                                                                                                                  | Simultaneous senders; long messages; load and scale measurements and graphs | Report §4 and §5                                                  |
| Mustafa Yiğit Çoçgun | Server log; heartbeat that drops dead connections; malformed-frame tool                                                                                         | Clients killed suddenly; run across machines; packet captures               | Report §6                                                         |
| Alper Yıldırım       | Report build and checks                                                                                                                                         | Unit and integration tests; test evidence package                           | Report §1, §2 and §7; final report; slides; submission            |

_Table 7.1: Tasks undertaken by each member._

All members agree with this statement.

## 7.2 Libraries and tools

The server and the client use only Node.js (22 or later) and its built-in modules, such as `node:net` and `node:readline`: there is no third-party library at run time. The npm packages below are for development only, at the versions pinned in `package.json`.

- **Lint and formatting:** ESLint 10.15.0 (with `@eslint/js` 10.0.1 and `globals` 17.14.0) and Prettier 3.10.1.
- **This report:** marked 18.4.0 (Markdown to HTML), Mermaid 12.4.1 (diagrams) and puppeteer-core 26.0.0 (printing to PDF through an installed browser). The load graphs were drawn by our own script (`evidence/scale/analyze.js`).
- **Network tools:** Wireshark, `tcpdump` and `tshark` for the packet captures; VirtualBox with Ubuntu 24.04 and Kali VMs, and WSL2, for the run across machines and the network namespaces.
- **GitHub** issues, pull requests and Actions for planning, code review and CI.

## 7.3 AI-assisted tools

Table 7.2 lists every AI-assisted tool used and what it was used for, as the assignment requires.

| Member               | AI-assisted tools                | Used for (help with)                                                                                        |
| -------------------- | -------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| Kürşat Kerem Çevlik  | Claude (Anthropic)               | Tests for the framing codec and disconnects; protocol specification and design document                     |
| Ziyad Alboghdady     | Claude (Anthropic)               | Tests for usernames, rooms and private messages; report §3                                                  |
| İsmail Kerem Erkul   | Gemini (Google)                  | Tests for the client commands; README; live-demo script                                                     |
| Ammar Al Baghajati   | Claude (Anthropic)               | Tests for simultaneous senders, long messages and load; report §4 and §5                                    |
| Mustafa Yiğit Çoçgun | ChatGPT (OpenAI); GitHub Copilot | ChatGPT: heartbeat and client-kill tests, packet-capture notes, report §6. Copilot: review of three changes |
| Alper Yıldırım       | Claude (Anthropic)               | Unit and integration tests; test evidence index; report §1, §2 and §7; report build                         |

_Table 7.2: AI-assisted tools._

## 7.4 References

1. W. Eddy (ed.), _Transmission Control Protocol (TCP)_, RFC 9293, IETF, August 2022. <https://www.rfc-editor.org/rfc/rfc9293.html>
2. Node.js v22 documentation: _net_ and _stream_. <https://nodejs.org/docs/v22.22.1/api/net.html>, <https://nodejs.org/docs/v22.22.1/api/stream.html>
3. Wireshark. <https://www.wireshark.org/>
4. Project repository: source code, protocol specification, design, test evidence, and the history of every task and review. <https://github.com/KursatKerem56/multi-user-chat>
