| @mustafacocgun | Claude (Anthropic); GitHub Copilot | Help with writing tests and documentation; Copilot reviewed three pull requests || @Ammarito9 | Claude (Anthropic) | Help with writing tests and documentation || @ismailkeremerkul | Claude (Anthropic) | Help with writing tests and documentation, and with the client code || @ziyad-alboghdady | Claude (Anthropic) | Help with writing tests and documentation, and with server code || @KursatKerem56 | Claude (Anthropic) | Help with writing tests and documentation |# 7. Contributions and resources

## 7.1 Contribution statement

The work was split into the issues of the project roadmap (#43). Each issue had one owner, who did the work and opened its pull request; Table 7.1 lists them. Once CI was set up (#2), it ran lint, the format check and the tests on Node.js 22 and 24 for every pull request. All 38 pull requests from the other members were approved by a second member before they were merged; @KursatKerem56, as lead, reviewed 35 of them and merged their own 11 without a second approval.

| Member            | Tasks                                                                                                                                                  | Issues                            |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------- |
| @KursatKerem56    | Project setup and CI; protocol specification and concurrency model; framing codec; server listener and dispatch; disconnect cleanup; most code reviews | #1–#6, #12, #72                   |
| @ziyad-alboghdady | Usernames, rooms, room messages, private messages and the user list; existing-username scenario; report §3                                             | #7–#11, #24, #34                  |
| @ismailkeremerkul | Client: connecting, commands, sending while receiving, lost connections; README; normal-operation and error scenarios; live demo                       | #14–#16, #21, #26, #30, #41       |
| @Ammarito9        | Load generator; simultaneous senders, long messages, load and scale measurements and graphs; report §4 and §5                                          | #19, #22, #23, #27, #35, #36      |
| @mustafacocgun    | Server log; heartbeat; malformed-frame tool; client-kill scenario; run across machines; packet captures; report §6                                     | #13, #17, #20, #25, #28, #29, #37 |
| @AlperYildrm      | Unit and integration tests; evidence index; report §1, §2 and §7; report build and assembly; slides; submission                                        | #18, #31–#33, #38–#40, #42        |

_Table 7.1: Who did what. Issue numbers refer to the project's GitHub repository._

<!-- TODO: each member confirms Table 7.1 before submission; then replace this comment with "All members agree with this statement." -->

## 7.2 Libraries and tools

The server and the client use only Node.js (22 or later) and its built-in modules, such as `node:net` and `node:readline`: there is no third-party library at run time. The tools used to build, test and document the project are in Table 7.2. The load graphs were drawn by our own script (`evidence/scale/analyze.js`), without a plotting library.

| Library or tool                             | Version | Used for                                                          |
| ------------------------------------------- | ------- | ----------------------------------------------------------------- |
| ESLint, `@eslint/js`, `globals`             | 10.15.0 | Lint (npm, development only)                                      |
| Prettier                                    | 3.10.1  | Code and document formatting (npm, development only)              |
| marked                                      | 18.4.0  | Report: Markdown to HTML (npm, development only)                  |
| Mermaid                                     | 12.4.1  | Report: the diagrams of section 2 (npm, development only)         |
| puppeteer-core                              | 26.0.0  | Report: printing to PDF through an installed Chrome or Edge (npm) |
| Wireshark, `tcpdump`, `tshark`              | –       | Packet captures and their annotation (#29)                        |
| VirtualBox, Ubuntu 24.04 and Kali VMs, WSL2 | –       | Run across machines (#28); network namespaces for #17 and #29     |
| GitHub: issues, pull requests, Actions      | –       | Planning, code review and CI                                      |

_Table 7.2: Libraries and tools, with the versions pinned in `package.json`._

## 7.3 AI-assisted tools

Table 7.3 lists every AI-assisted tool used and what it was used for, as the assignment requires. GitHub Copilot's automatic pull-request review commented on three pull requests (#62, #71, #95).

| Member            | AI-assisted tools  | Used for                                  |
| ----------------- | ------------------ | ----------------------------------------- |
| @KursatKerem56    | _(#38)_            | _(#38)_                                   |
| @ziyad-alboghdady | _(#38)_            | _(#38)_                                   |
| @ismailkeremerkul | _(#38)_            | _(#38)_                                   |
| @Ammarito9        | _(#38)_            | _(#38)_                                   |
| @mustafacocgun    | _(#38)_            | _(#38)_                                   |
| @AlperYildrm      | Claude (Anthropic) | Help with writing tests and documentation |

_Table 7.3: AI-assisted tools._

## 7.4 References

1. W. Eddy (ed.), _Transmission Control Protocol (TCP)_, RFC 9293, IETF, August 2022. <https://www.rfc-editor.org/rfc/rfc9293.html>
2. Node.js v22 documentation: _net_ and _stream_. <https://nodejs.org/docs/v22.22.1/api/net.html>, <https://nodejs.org/docs/v22.22.1/api/stream.html>
3. Wireshark. <https://www.wireshark.org/>
4. Project repository, with the protocol specification (`docs/PROTOCOL.md`), the design (`docs/DESIGN.md`) and all test evidence (`evidence/`). <https://github.com/KursatKerem56/multi-user-chat>
