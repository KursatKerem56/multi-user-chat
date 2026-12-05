# 6. Evaluation

This section explains section 5's results with TCP's behaviour, then weighs limits and next steps.

## 6.1 The results in TCP terms

**A byte stream, not messages.** A maximum-size message written in 45 pieces arrived as 45 chunks, and five messages written at once as one chunk (section 5.3). TCP offers "a reliable, in-order, byte-stream service to applications" (RFC 9293, section 2.2): it keeps bytes and their order, not the boundaries between messages, so our 4-byte length prefix restores them.

**Segmentation and Nagle.** TCP, not our code, cut one 60,048-byte frame into 42 segments of at most 1,448 bytes (capture P4). Node.js starts with Nagle's algorithm on ("When a TCP connection is created, it will have Nagle's algorithm enabled."), and that algorithm "buffers all user data … until the outstanding data has been acknowledged or until the TCP endpoint can send a full-sized segment" (RFC 9293, section 3.7.4). A chat line could then wait for the previous one's acknowledgement, so both programs call `setNoDelay(true)`. Capture P5 still carried 17 frames in one 1,394-byte segment, because "In all cases, sending data is also subject to the limitation imposed by the slow start algorithm" (same section): frames written once the congestion window was full left together.

**FIN or RST.** On Linux, a killed client's operating system closed with FIN when nothing was unread and with RST when data was waiting (K1–K4, P2, P3); on Windows, K1 gave RST even for an idle client. RFC 9293 describes the unread-data case: a host with a half-duplex close that closes "while received data is still pending … SHOULD send a RST to show that data was lost" (section 3.6.1). Writing to a client already gone fails with EPIPE (the load runs). The server cleans up the same way after FIN, RST or EPIPE, so in K1–K4 the room was told and the name freed every time.

**Half-open connections.** When a client's link was cut (H1, K5, P6), neither FIN nor RST arrived; RFC 9293 calls such a connection "half-open" (section 3.5.1). Sending does not reveal it soon: P6's ping was only retransmitted, and TCP gives up after "at least 100 seconds" (section 3.8.3). Keep-alives "MUST default to off", and their interval to "no less than two hours" (section 3.8.4). Ours start after 60 s of silence, later than the heartbeat's 45–48 s, and "Keep-alive packets MUST only be sent when no sent data is outstanding" (same section), so in P6, with the ping unacknowledged, none could be sent. A probe also only seeks "a response from the TCP peer", which the kernel of a client whose program has hung still gives. Hence the heartbeat: the server dropped the client 45.2 s after its last data, within the designed 45–48 s.

**Head-of-line blocking.** In-order delivery means segments after a lost one are "held for later processing" (RFC 9293, section 3.10.7.4). Our runs did not test random packet loss (loopback and virtual links), so they cannot show it; the design keeps it to one client: "Other members are never delayed, because their writes go to their own queues" (DESIGN.md section 5). The event loop is the application-level version: handlers run one at a time (D3, section 5.1), so one slow handler would delay everyone. The loop was mostly idle: 6.3–28.1 % of a core with 100 clients at fixed rates (Table 5.2).

**Flow control and slow receivers.** "The window sent in each segment indicates the range of sequence numbers the sender of the window (the data receiver) is currently prepared to accept" (RFC 9293, section 3.8.6). When a client stops reading, its window closes and Node.js queues what the kernel cannot send: "calls to `write()` will buffer `chunk`, and return false". The server bounds that queue at 1 MiB for 2 s, or 4 MiB at once (DESIGN.md section 5). In two no-delay runs this dropped 9 bots and memory peaked at 112 and 123 MB, but in one of them 15,858 messages were never relayed (section 5.4).

**Localhost and the LAN.** Median mean latency was 2.4 ms on localhost and 4.5–9.6 ms from the other machines (section 5.1). The PC's pings took under 1 ms to the server VM and 2 to 6 ms to the hotspot's gateway, so the PC's extra time did not come from the radio; the Kali VM's path was not pinged. Fan-out matters too: on loopback the p95 grew from 1.6 ms with 5 clients to 26.0 ms with 100 (Table 5.2).

## 6.2 Limitations

Section 1 lists the limits we accepted; the results show their cost.

- **One core.** With one event loop, the server used about 95 % of one core at the no-delay limit and cannot use the machine's other 19 threads (section 5.4). That suits the "few tens of users" section 1 assumes, not thousands of active users.
- **Overload loses messages.** Nothing slows a fast sender; a reader who falls behind is dropped, and in section 5.4 others lost messages too.
- **No TLS, no authentication.** Capture P1 shows each message as readable JSON: anyone on the network can read the chat, and anyone can take a name once its owner has left.
- **No persistence.** A restart loses every user and room.
- **Slow failure detection.** A user whose link died stays online for up to 48 s.
- **The evidence itself.** Most runs used loopback or virtual links, so random packet loss and Wi-Fi delay went untested, and the load generator's single thread (98–99 % busy) limits the no-delay figures too.

## 6.3 Future work

- **Encryption and login.** Run the same framing over TLS (`node:tls`) and check a password or token at `register`.
- **More than one core.** Run several server processes sharing room state, tested with a multi-threaded load generator.
- **Limits on senders.** Cap each client's send rate, so an overloaded server slows senders instead of dropping readers.
- **A real network.** Repeat the run between separate computers over Wi-Fi with packet loss, captured, to see loss recovery and head-of-line blocking.

**Sources.** RFC 9293, _Transmission Control Protocol (TCP)_, W. Eddy (Ed.), August 2022, <https://www.rfc-editor.org/rfc/rfc9293.html>. Node.js v22.22.1 documentation, `net` and `stream` modules: <https://nodejs.org/docs/v22.22.1/api/net.html>, <https://nodejs.org/docs/v22.22.1/api/stream.html>.
