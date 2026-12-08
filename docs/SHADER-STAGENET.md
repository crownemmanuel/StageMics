# Shader on StageNet: discovery and one-click pairing with StageMics

Instructions for the agent building Shader (the camera/recorder app). Written December 8, 2026 from the StageMics side. StageMics, LiveStage and StageLight already find each other with **StageNet**, a small UDP broadcast protocol. Shader joins it, and pairing for scene markers becomes **Request connection → Allow on the other computer**, with no typed keys.

The full wire spec is `shared/stagenet.ts`, kept identical in the StageMics, LiveStage and StageLight repositories (StageMics: `~/Documents/Projects/stagemics/shared/stagenet.ts`). Copy it into Shader as the reference, with the two additions below. The marker protocol itself does not change: StageMics still talks to Shader's recorder over HTTP (`/recorder/v1/session`, `/clock/probe`, `/sessions/{id}/events`) with `Authorization: Bearer <pairing key>`. StageNet only replaces the copy-paste of the IP and key.

## 1. StageNet in one paragraph

UDP port **1449**. Every datagram is the text `StageNet/1\n` followed by one JSON object (UTF-8, at most 1400 bytes); ignore anything else.
- **Sockets.** Each app binds 1449 on 0.0.0.0 with SO_REUSEADDR (and SO_REUSEPORT where it exists), so several apps on one computer all hear the broadcasts. It sends from a second socket on a port of its own, its `ctl` port.
- **Announcing.** Every 2 s an app broadcasts a `here` message to the broadcast address of each IPv4 network it has. It answers a `who` with a `here` sent straight back, and answers a `ping` with a `pong`, both sent to the sender's address and port.
- **Peers.** A peer not heard from for 7 s is gone. A `bye` removes it at once.
- **Addresses.** Use the address its packets come from. An address typed by hand gets a `who` sent straight to it, which also works across subnets.

### Shader's `here`

```json
{ "t": "here", "id": "<random per install, kept across restarts>", "app": "shader", "name": "Camera PC",
  "version": "0.1.9", "host": "<computer name>", "addrs": ["172.16.10.88"], "ctl": <your sending port>,
  "ports": { "recorder": 9202 }, "protocols": { "stagenet": 1, "recorder": 1 },
  "show": "<take or session name, or null>", "showMachine": <true while recording>, "busy": null,
  "status": "Recording 'Sunday service' · 4 inputs", "links": [ { "to": "stagemics", "target": "172.16.10.73", "ok": true } ] }
```

## 2. Additions to `shared/stagenet.ts` (all four apps)

- `StageNetApp` gains **`"shader"`**, and `STAGENET_APPS` gains `shader: "Shader"`. `isApp` accepts it.
- Two new message types, sent **unicast to the other app's `ctl` port** from your sending socket:

```ts
/** Ask to pair for a service. The receiving app shows the request to its operator and never approves on its own. */
export interface StageNetPairAsk {
  t: "pair?"; id: string; app: StageNetApp; name: string;
  req: number;            // the requester's number for this request
  service: "markers";     // what the pairing is for
  code: string;           // 4 random digits, shown on BOTH screens so the operators know it's the right request
  key?: string; port?: number; // only when the KEY OWNER asks (Shader asking StageMics): its pairing key and recorder port
}
/** The answer, sent back to the requester's ctl port. */
export interface StageNetPair {
  t: "pair"; id: string; req: number; ok: boolean;
  reason?: string;        // when refused ("Declined", "Not ready: turn on the StageMics connection")
  key?: string; port?: number; // when Shader approves a StageMics request: its pairing key and recorder port
}
```

The StageMics agent adds these to `shared/stagenet.ts` in StageMics, LiveStage and StageLight. Shader's copy must match byte for byte.

## 3. The flow

**A. StageMics asks, Shader approves.** This is the usual case.
1. In StageMics (Settings → Shader video recorder), the operator picks Shader from the discovered list, or types its IP, and presses **Request connection**. StageMics sends `pair?` with a fresh `code` and shows "Waiting for approval on Camera PC… code 4821".
2. Shader pops up, in front, wherever the operator is: **"StageMics 'Show computer' (172.16.10.73) asks to send scene markers to your recordings. Code 4821. [Allow] [Deny]"**.
3. **On Allow**, Shader:
   - adds the requester's IP to its allowed senders;
   - turns on the show-network listener if it was off (say so in the popup);
   - remembers the pairing by the requester's StageNet `id`;
   - replies `pair` with `ok: true`, `key` and `port: 9202`.

   StageMics stores host, port and key, turns its Shader link on, and shows "Connected to Camera PC".
4. **On Deny or no answer in 60 s:** Shader replies `pair` with `ok: false` and a `reason`, or StageMics gives up after 60 s. StageMics shows "Camera PC declined" or "No answer from Camera PC".

**B. Shader asks, StageMics approves.**
1. In Shader (Recorder Studio → StageMics connection), the operator picks StageMics from the list, or types its IP, and presses **Request connection**. Shader sends `pair?` with `code`, plus its `key` and `port` (Shader owns the key).
2. StageMics pops up: **"Shader 'Camera PC' (172.16.10.88) asks to receive this StageMics' scene markers. Code 4821. [Allow] [Deny]"**.
3. On Allow, StageMics stores the host, port and key, turns its link on, and replies `pair` with `ok: true`. Shader then adds StageMics' IP to its allowed senders and remembers it by `id`.

**Either way, finish with a test.** StageMics' link polls `GET /recorder/v1/session` with the key at once, and both screens show the result: connected, recording or not recording.

## 4. Rules

- **Never approve on your own.** A request always needs the operator's click on the receiving computer. While one request from a peer is pending, ignore further requests from it. Ignore requests from ids you haven't heard a `here` from.
- **The key.** It travels once, unicast UDP on the show network, and only after the operator approves on the key owner's side, or when the key owner itself asks. It is never broadcast, shown, logged, put in StageNet `here`/status, MCP results or exports. A **"Forget"** on Shader removes the sender from the allowed list and rotates the key.
- **Follow by id, not IP.** When a paired peer's `here` shows a new address (DHCP), Shader updates the allowed-sender IP for that paired `id`, and StageMics updates the host it sends to. The link keeps working without a new pairing.
- **Discovery is read-only.** StageNet never starts or stops a recording or changes cameras. Pairing only sets up the marker link.
- **Show the network.** Recorder Studio → StageMics connection lists the StageMics (and other StageNet apps) it sees: name, IP, version, "paired" or "Request connection". For a paired StageMics, it shows whether markers are arriving.
- **Tests.** Cover encode/decode of `here`, `pair?` and `pair`; that a request is never auto-approved; Allow → key + allowlist; Deny and timeout; the paired peer's IP changing; key never in logs or status. Use a stand-in StageMics on loopback. Do not touch a real recording.

## 5. Show your own address

Every app's connection screen shows **this computer's own IPv4 addresses** at the top, show network first, with its ports, so the operator knows what to type on the other end if discovery can't see across the network. For example, Recorder Studio → StageMics connection: "This computer: 172.16.10.88 · recorder port 9202". StageMics, LiveStage and StageLight do the same on theirs.

## 6. Remote start: StageMics can start a recording

Today, when StageMics changes scene and Shader isn't recording, the marker is not sent and StageMics only says "Shader is not recording". Instead, StageMics will offer to **start** the recording.

- **A separate permission.** Starting a recording is more than sending markers, so the Allow pop-up on Shader has a second tick box: **"Also let it start recordings (with the default cameras)"**. It is ticked by default, because the producer wants it. The `pair` reply then carries `can: ["markers", "record"]` (or just `["markers"]`). Add `can?: string[]` to `StageNetPair`. Shader can change the permission later in its paired list.
- **Default recording cameras in Shader.** A setting in Recorder Studio: "Record by default" per input (a preset), saved across restarts. A remote start, and Shader's own quick start, record those inputs.
- **Two new HTTP endpoints** on the recorder port, with the same `Authorization: Bearer <pairing key>` and Origin refusal:
  - `GET /recorder/v1/inputs` returns `{ "inputs": [ { "id": "in1", "name": "Wide", "signal": true, "format": "1080p30", "default": true } ], "recording": false }`, so StageMics can show the cameras with the defaults ticked.
  - `POST /recorder/v1/recordings/start` with `{ "inputs": "default" | ["in1", "in3"], "name": "Salvation 2026 · Dec 8", "requestId": "<uuid>" }`. Answers:
    - `201 { recordingSessionId, sessionName, inputs }`.
    - `200` with the same body when it is the same requestId again, or when a take is already recording.
    - `403 code NOT_ALLOWED` when this StageMics isn't allowed to start recordings.
    - `422` for unknown inputs.
    - `503` with a plain `error` when Shader's own pre-flight fails (no signal, no disk space…).

    Shader runs its normal pre-flight; a remote start never skips it.
- **The operator on Shader always sees it:** a banner "Recording started by StageMics 'Show computer'". Stopping stays on Shader. There is no remote stop in this version.
- **Tests:** a start with defaults, a start with chosen inputs, a repeated requestId, start refused without the permission, refused when pre-flight fails, no recording ever started without a paired, permitted StageMics.

## 7. What StageMics does (being built on the StageMics side)

StageMics adds the same two messages, the Request connection button and list on its Shader card, the incoming-request popup, and follow-by-id. Until both sides have it, the manual way still works: Shader's pairing key pasted into StageMics, with StageMics' IP in Shader's allowed senders.
