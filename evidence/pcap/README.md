# Packet captures of the chat protocol

Issue #29. Real packets of the unchanged server and client, for each item of the issue: the TCP handshake and a clean close, the end of a client that dies, our framing bytes on the wire, a long message split by TCP, small messages merged into one segment, and the display filters used. Every capture has an annotated `.pcapng`: Wireshark shows, on each data segment, which chat frames it carries.

## Results summary

| ID  | Item of #29                                          | Capture        | Result |
| --- | ---------------------------------------------------- | -------------- | ------ |
| P1  | Handshake, framing bytes, FIN/ACK on a clean `/quit` | `connect-quit` | PASS   |
| P2  | A killed client with nothing unread: FIN             | `kill-idle`    | PASS   |
| P3  | A killed client with unread data: RST                | `kill-unread`  | PASS   |
| P4  | A long message split over many TCP segments          | `long-message` | PASS   |
| P5  | Several small messages merged into one segment       | `coalesce`     | PASS   |
| P6  | A client whose link is cut: no FIN, no RST           | `adapter-down` | PASS   |

## Test environment

| Item         | Value                                                                                                                                                                                  |
| ------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Date         | 2026-11-27, 07:49:46 to 07:51:08 UTC (10:49 to 10:51 +03); each capture's own times are in its `.meta.txt`                                                                              |
| Tester(s)    | @mustafacocgun                                                                                                                                                                         |
| Commit       | `1401f95` (`.meta.txt`: 0 uncommitted files in server, client, common, tools)                                                                                                            |
| Node.js      | v22.22.1                                                                                                                                                                               |
| Machine      | One Windows PC, WSL2 (Linux 6.18.33.2-microsoft-standard-WSL2)                                                                                                                         |
| Network      | Two network namespaces joined by a virtual cable (veth): MTU 1500, segmentation offloads off, 25 ms delay each way (a 50 ms round trip), permanent neighbour entries                 |
| Addresses    | Server `10.29.0.1:5050` (namespace A); the captured client `10.29.0.2` (namespace B); other clients on `127.0.0.1` in A, so their traffic is not in the captures                       |
| Capture      | `tcpdump` on A's end of the cable, capture filter `tcp port 5050`; 0 packets dropped in every capture (`.tcpdump.txt`). It records a packet from B when it reaches A, and a packet from the server 25 ms after the server sent it, once A's delay has passed |
| Analysis     | Wireshark 4.6.10 for Windows (`tshark`, `editcap`)                                                                                                                                     |

## Setup

```sh
# Linux, no sudo: each capture runs in a new user and network namespace.
unshare -rn bash tools/pcap/capture.sh connect-quit   # also: kill-idle, kill-unread, long-message, coalesce, adapter-down
node tools/pcap/annotate.js evidence/pcap/2026-11-27-connect-quit.pcap
```

`tools/pcap/capture.sh` builds the two namespaces, starts the server, records the cable with `tcpdump` while `tools/pcap/scenario.js` plays the scenario with real client processes, and refuses the capture if `tcpdump` dropped a packet. `tools/pcap/annotate.js` refuses a capture with a missing segment, a segment larger than 1460 bytes, or a connection whose SYN or SYN-ACK is missing, then writes the `.frames.txt` and the `.pcapng`. Neither tool overwrites a file: a new capture is named with its UTC date and time, for example `2026-11-28T091530Z-connect-quit.pcap`. The six captures here were made before that change and carry only the date.

Why the setup looks like this:

- **A real link, not loopback.** Loopback's MTU is 65,536 bytes, so a 60 KB message would travel in one packet. The cable has a normal Ethernet MTU of 1500.
- **Offloads off.** With segmentation offload on, `tcpdump` sees the kernel's buffer before it is cut into segments: in a test, a 60,000-byte send showed as 5 "segments" of up to 16,560 bytes.
- **A 25 ms delay each way.** Without delay, acknowledgements come back at once and our frames never queue (P5).
- **Permanent neighbour entries.** They put the cut of P6 beyond the server's next hop, as with a router in between. In a test without them, the server's ARP lookup for the client failed 8.5 s after the cut, and from then on its kernel dropped the retransmissions before they reached the cable: that is what happens when the client sits on the server's own LAN segment.

Files of each capture (`evidence/pcap/2026-11-27-<capture>.*`):

| File           | What it holds                                                                 |
| -------------- | ----------------------------------------------------------------------------- |
| `.pcap`        | the capture as `tcpdump` wrote it                                             |
| `.pcapng`      | the same packets, with a comment on each SYN, FIN and RST and on each data segment with new bytes (a retransmission gets none) |
| `.frames.txt`  | for each direction: the chat frames each data segment carries (chat frames are numbered from 1 in each direction) |
| `.server.log`  | the server's log during the capture                                           |
| `.steps.txt`   | what the scenario did, with times                                             |
| `.meta.txt`    | command, commit, times, machine, network, offloads and `tcpdump` counts       |
| `.tcpdump.txt` | `tcpdump`'s own messages, with its packet counts                              |

## Display filters

The capture filter `tcp port 5050` keeps only the chat server's traffic. In Wireshark:

| Display filter                                                    | Why                                                                    |
| ----------------------------------------------------------------- | ---------------------------------------------------------------------- |
| `tcp.flags.syn == 1 \|\| tcp.flags.fin == 1 \|\| tcp.flags.reset == 1` | only the packets that open and close connections                       |
| `tcp.len > 0`                                                     | only segments that carry data (hides the bare acknowledgements)       |
| `tcp.dstport == 5050`, `tcp.srcport == 5050`                      | one direction: client to server, or server to client                  |
| `frame.comment contains "complete frames"`                        | the segments that carry two or more whole chat frames (P5)           |
| `tcp.analysis.retransmission`                                     | segments TCP sent again because no acknowledgement came (P6)          |

## Captures

### P1: Handshake, framing bytes and a clean close

- **Initial conditions:** server running in A.
- **Steps:** the client `alice` (in B) connects, registers, joins `lab`, says `hi` and types `/quit`.
- **Expected:** a three-way handshake; every message in one frame of a 4-byte length and JSON (PROTOCOL.md section 2); a FIN from each side after `quit`, the server's first ("`ok`, then the server closes the connection", PROTOCOL.md section 4).
- **Observed:** as expected (19 packets).
  - Frames 1 to 3: SYN from `10.29.0.2`, SYN-ACK 25.1 ms later, ACK 25.2 ms after that: the 25 ms delay each way.
  - Frame 6: alice's `register`, 49 bytes. They are **byte for byte the first example of PROTOCOL.md section 10**: `00 00 00 2d` (45), then `{"type":"register","id":1,"username":"alice"}`. Frame 8, the server's `ok`, is byte for byte its second example (43 bytes).
  - Frame 11: `hi`, alone in its segment: `00 00 00 2e` (46), then `{"type":"say","id":3,"room":"lab","text":"hi"}`.
  - Frames 17 and 18: FIN from the server, then from alice.
- **Evidence:** `2026-11-27-connect-quit.*`

### P2: A killed client with nothing unread

- **Initial conditions:** server running; `bob` (in B) joined `lab`.
- **Steps:** after 500 ms idle, SIGKILL to bob's client process.
- **Expected:** bob's operating system closes the socket for the dead process; with nothing unread it sends FIN. The server cleans up as for any disconnect (DESIGN.md section 6.3).
- **Observed:** frame 12: FIN from `10.29.0.2`; frame 13: the server's FIN. Server log: `bob (10.29.0.2:46402) disconnected: eof (abrupt)`. Compare #25's K1, where a re-run with Node for Windows saw RST instead.
- **Evidence:** `2026-11-27-kill-idle.*`

### P3: A killed client with unread data

- **Initial conditions:** server running; `bob` (in B) and `carol` (next to the server) in `lab`.
- **Steps:** SIGSTOP to bob's client, so it stops reading; carol sends `u01` to `u20`; then SIGKILL to bob.
- **Expected:** bob's system still receives the 20 messages but nobody reads them. A socket closed with unread data ends with RST, not FIN (DESIGN.md section 6.3).
- **Observed:** frame 21 carries 12 of the messages in one segment (984 bytes). Frame 23: RST from `10.29.0.2` as bob dies. Frame 24 is carol's `left` notice for bob (69 bytes). The server sent it when carol quit (its log: 07:49:51.998), before bob's RST reached it (frame 23 at 07:49:52.013; the log shows the reset at 52.014); the capture shows it after the RST, at 07:49:52.024, because it records the server's packets after A's 25 ms delay. Frame 25 (07:49:52.049): bob's system answers it with a bare RST. Server log: `disconnected: reset (abrupt)`. Without the SIGSTOP the same kill ends with FIN (`tests/pcap-scenario.test.js`, checked by removing it).
- **Evidence:** `2026-11-27-kill-unread.*`

### P4: A long message split by TCP

- **Initial conditions:** server running; `alice` (in B) and `bob` (next to the server) in `lab`.
- **Steps:** alice sends one line of 60,000 characters.
- **Expected:** one chat frame (PROTOCOL.md section 2 allows payloads up to 65,536 bytes), which TCP splits into segments of at most 1448 bytes: the MTU of 1500 minus 20 bytes of IP header, 20 of TCP header and 12 of the timestamp option. The receiver must join them again (PROTOCOL.md section 2, "Why a length prefix").
- **Observed:** alice's frame is 60,048 bytes (a 4-byte length and 60,044 bytes of JSON). TCP sent it in **42 segments, frames 12 to 58: 41 of 1448 bytes and one of 680**. The server's echo of the message to alice (60,079 bytes) is split the same way. bob printed the whole message. These are the TCP segment counts that #23 (PR #77) left to this issue.
- **Evidence:** `2026-11-27-long-message.*`

### P5: Small messages merged into one segment

- **Initial conditions:** server running; `bob` (in B, behind the 50 ms round trip) and `carol` (next to the server) in `lab`.
- **Steps:** carol sends `m01` to `m30` as fast as her client sends them, each in its own `say` request.
- **Expected:** the server writes each frame to bob's socket at once, with Nagle off (DESIGN.md section 3). Still, "frames can still arrive coalesced when several are queued" (DESIGN.md section 3): while bob's acknowledgements are on their way back, the frames written in the meantime wait in the server's kernel and leave together. The receiver's decoder splits them by their length prefixes.
- **Observed:** `m01` to `m08` each left in their own segment (frames 12 to 19). Then **frame 25 carried `m09` to `m25`, 17 complete frames in one 1394-byte segment**, and frame 26 carried `m26` to `m30` (5 frames, 410 bytes). bob printed all 30, in order.
- **Evidence:** `2026-11-27-coalesce.*`

### P6: A client whose link is cut

- **Initial conditions:** server running; `bob` (in B) and `carol` (next to the server) in `lab`; nothing in flight to bob.
- **Steps:** everything to and from namespace B is dropped, while its link stays up (like a pulled cable further along the path).
- **Expected:** no FIN and no RST reach the server. 15 s after bob's last data the server sends a `ping`, and another 15 s later; neither is answered, so 45 to 48 s after bob's last data it drops him as `heartbeat-timeout` (#17, DESIGN.md section 6.3).
- **Observed:**
  - Frame 13 (07:50:18.828 UTC): the server's `ping` (19 bytes), 15.53 s after bob's last data (frame 9, bob's `join` request).
  - Frames 14 to 21: TCP sends the same 19 bytes again. After +0.26 and +0.29 s, each wait is about twice the one before: +0.54, +1.06, +2.18, +4.36, +8.44 and +17.15 s. The second `ping` never appears on the cable: it waits in the kernel behind the first.
  - Server log, 07:50:48.841 UTC: `sent nothing for 45.5 s and did not answer 2 pings, disconnecting`, then `heartbeat-timeout`. Nothing appears on the cable at that moment.
  - Frame 21 (07:50:53.106 UTC): TCP retransmits the `ping` again, 4.3 s after the server dropped bob. No FIN in the 20 s that follow: the server's FIN waits behind the unacknowledged `ping`.
- **Evidence:** `2026-11-27-adapter-down.*`

## Screenshots

Taken in Wireshark 4.6.10 for Windows from the `.pcapng` files, with an extra **Comment** column that shows each packet's comment, so the annotations are in the pictures. To open the same view (copy the `.pcapng` to a Windows folder if Wireshark cannot open the WSL path):

```
Wireshark -r <capture>.pcapng -Y "<display filter>" -g <packet> -o "gui.column.format:\"No.\",\"%m\",\"Time\",\"%t\",\"Source\",\"%s\",\"Destination\",\"%d\",\"Length\",\"%L\",\"Comment\",\"%Cus:frame.comment:0:R\",\"Info\",\"%i\""
```

Screenshot 8 adds `-t dd`, so its Time column is the gap since the previous displayed packet.

| #   | Screenshot                                             | Display filter                                                      | Selected | What it shows |
| --- | ------------------------------------------------------ | ------------------------------------------------------------------- | -------- | ------------- |
| 1   | [connect-quit-1](2026-11-27-connect-quit-1.png)        | `tcp.stream == 0`                                                   | frame 1  | P1 as a whole: the handshake (frames 1 to 3, 25 ms apart), every chat frame of the connection, and a FIN from each side (17, 18) |
| 2   | [connect-quit-2](2026-11-27-connect-quit-2.png)        | `frame.number == 6`                                                 | frame 6  | alice's `register` frame in the bytes: `00 00 00 2d` (45), then `{"type":"register","id":1,"username":"alice"}`, byte for byte the first example of PROTOCOL.md section 10 |
| 3   | [connect-quit-3](2026-11-27-connect-quit-3.png)        | `tcp.flags.fin == 1`                                                | frame 17 | the server's FIN (frame 17) before alice's (frame 18) |
| 4   | [kill-idle-1](2026-11-27-kill-idle-1.png)              | `tcp.flags.fin == 1 \|\| tcp.flags.reset == 1`                       | frame 12 | P2: FIN from the killed client |
| 5   | [kill-unread-1](2026-11-27-kill-unread-1.png)          | `tcp.flags.fin == 1 \|\| tcp.flags.reset == 1`                       | frame 23 | P3: RST from the killed client (frame 23) and the bare RST (frame 25) |
| 6   | [long-message-1](2026-11-27-long-message-1.png)        | `tcp.dstport == 5050 && tcp.len > 0`                                | frame 30 | P4: alice's 60,048-byte frame as 41 segments of 1448 bytes of data (1514 on the wire) and one of 680, each labelled with the bytes it carries |
| 7   | [coalesce-1](2026-11-27-coalesce-1.png)                | `frame.comment contains "complete frames"`                          | frame 25 | P5: frame 25 carrying chat frames 13 to 29, frame 26 carrying 30 to 34, and the first length prefix `00 00 00 4e` (78) in frame 25's bytes |
| 8   | [adapter-down-1](2026-11-27-adapter-down-1.png)        | `tcp.srcport == 5050 && tcp.len > 0`, with `-t dd`                  | frame 13 | P6: the `ping` (15.47 s after the server's previous segment, frame 11; 15.53 s after bob's own last data), then its retransmissions 0.26 to 17.15 s apart |
