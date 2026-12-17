# StageMics

A small show-control app for the actors' radio mics. It owns the connection to the Allen & Heath dLive and mutes / unmutes the drama mics scene by scene and cue by cue, puts "voice effects" on them (sends into the desk's FX units), and gives the crew a phone page for the backstage mic check. With the mics' audio coming in over Dante it also shows each pack's signal, warns when the next scene's packs are silent, and records the show as one track per character. LiveStage (the LED-wall app) drives it over OSC; an agent can drive it over MCP.

It is deliberately light and separate from LiveStage: a Node service (`app/server/`) and two small React pages (`app/ui/`, built to `app/dist/`), shipped as a Tauri desktop app for Windows and macOS that runs the service next to itself ([RELEASES.md](RELEASES.md)). Nothing from LiveStage's UI, no Three.js.

## Starting it

Installed: open **StageMics**. From the source:

```bash
pnpm dev            # the desktop app (builds the screens and the service executable first)
pnpm serve          # the service only (no window): open http://localhost:1450
pnpm ui:dev         # screens with hot reload on http://localhost:1452 (run pnpm serve as well)
pnpm ui:build       # build the screens into app/dist/
pnpm check          # end-to-end test against the pretend desk (never touches a real desk)
pnpm fake-dlive     # a pretend dLive on 127.0.0.1:51325 (see below)
pnpm mcp            # the MCP server (an agent starts it; see "Agents")
pnpm build:audio    # the Dante capture helper (native/audio, Rust); pnpm dev builds it too
```

The desktop app starts the service and quits it with the window. If the service stops by itself while the app is open, the app starts it again (five quick stops in a row and it gives up): the screen reconnects on its own, the desk keeps every mic as it was, the scene and cue are restored and a recording carries on. If a service is already answering on port 1450 (for example `pnpm serve`), the window uses that one instead.

On a Mac the service keeps the computer from falling asleep while it runs (`caffeinate`, idle sleep only: the display may still sleep and closing the lid still sleeps), so a show computer that only gets OSC from LiveStage does not doze off mid-show. `SOUND_KEEP_AWAKE=0` turns that off. On Windows set the power plan to never sleep.

Service options (arguments or environment):

| Argument | Env | Default |
| --- | --- | --- |
| `--data <dir>` | `SOUND_DATA_DIR` | `~/Library/Application Support/StageMics/` |
| `--dist <dir>` | `SOUND_DIST_DIR` | `app/dist` next to the server |
| `--http-port <n>` | `SOUND_HTTP_PORT` | 1450 |
| `--osc-port <n>` | `SOUND_OSC_PORT` | 1451 |
| `--desk-readonly` | `SOUND_DESK_READONLY=1` | off: only questions ever go to the desk |
| `--open` | | open the operator window once listening |
| | `SOUND_KEEP_AWAKE=0` | on: a Mac does not idle-sleep while the service runs |

Once HTTP and OSC are listening it prints one machine-readable line, then keeps logging:

```
SOUND_READY {"url":"http://localhost:1450","http":1450,"osc":1451,"data":"…","pid":123}
```

SIGTERM / SIGINT save the show and the live state and close every socket. A port that is already taken makes it exit (code 2 for HTTP, 1 for OSC).

## Ports

| Port | What |
| --- | --- |
| 1450 TCP | operator screen `/`, backstage page `/backstage`, JSON API `/api/…`, WebSocket `/ws` |
| 1451 UDP | OSC commands from LiveStage |
| 1449 UDP | the show network (StageNet): announces itself and hears StageMics, LiveStage and StageLight; plus one UDP port of its own for answers (`SOUND_STAGENET_PORT`, `SOUND_STAGENET=off`) |
| 1452 TCP | `pnpm ui:dev` only |
| 9202 TCP (out) | Shader's video recorder, when the link is on (StageMics is the client; host and port in Settings → General) |

The service listens on every interface so phones on the LAN reach `/backstage`. The operator screen, its WebSocket and the API answer **only this computer** (a LAN visitor to `/` is sent to `/backstage`) unless Settings → General → "Allow the operator screen from other computers" is ticked. The backstage page can only assign mics and confirm scenes. Requests from a web page on another origin are refused.

## Data

In the data folder, every write is a temp file + rename:

- `show.json`: mics → desk inputs, characters, scenes (cast, per-scene mic assignment, cues), effect presets. Versioned (`version`), migrated on load (`migrateShow` in `app/server/model.ts`); a file that cannot be read is kept as `show.json.broken-<time>` and the app starts from the demo show.
- `settings.json`: this computer's desk address, sync mode, cloud keys.
- `live.json`: the active scene / cue / effects and the send levels effects took over, so a restart shows where the show was. Nothing is re-sent to the desk on start.
- `shader-link.json`: the Shader link's outbox (scene markers Shader has not saved yet), the scene it last reported and its recent markers, so a restart neither loses nor repeats one.
- `backups/`: the show as it was before a show file was opened over it (the newest 30).
- `show-presets/`: show presets saved in Settings → General (one file each, photos included; removed only from that card).
- `photos/`: character photos. `sound.log`: the log (also on Settings → General).

Recordings live apart from the data folder, in **StageMics Recordings** in the home folder unless Recorder → Recorder settings names another (an external SSD is a good place): see [Dante audio and the recorder](#dante-audio-and-the-recorder).

A first start seeds a demo show (the mock-up's cast and scenes). **Import from LiveStage** is the real path.

## What the operator sees

**Show mode**: scenes on the left; the scene header with **Activate scene**, **Next cue** (with the next cue's name), **End scene** and a smaller **UNMUTE ALL**; the cue strip (more than 7 cues: 5 around the current one with "N earlier" / "+N more"); a card per cast member in mic order (compact when more than 6) with a big **LIVE / MUTED** toggle; tap the face or name for the voice-effect panel (None / presets, Light / Medium / Full). **MUTE ALL** in the top bar, the **All mics** drawer with all 12, an amber banner when a mic that is not in the active scene is live, status pills for the dLive, LiveStage (lime: OSC in the last 20 s) and sync, and the QR button for the backstage page.

What a card shows is what the **desk** reports: if someone mutes a channel on the surface, the card follows. While the desk link is down the screen says so, and mic changes wait and go out the moment it is back.

**Saved levels**: **Save levels** under the scene title stores each cast member's fader as the desk reports it now, **per character** (Mary's level follows Mary onto another pack), and shows "Levels saved 20:14"; each card then shows **SAVED +2**. Saving again asks first. When the scene goes live (Activate, LiveStage's `scene/activate` or a `cue/go` into it, an agent) each of them gets their saved level plus their **trim**; cast members with nothing saved, and the music / extra channels, are left alone. Later cues in the same scene never move a fader, so rides within a scene stay. The **trim** is tonight's correction: when a scene is left (another goes live, or End scene), for everyone with a saved level there, trim = where their fader is now − that saved level. Mary saved at 0 dB in scene 1 and pulled to −3 dB during it comes into scene 2 (saved +2 dB) at −1 dB. One fader step (about half a dB) or less is no trim, it stops at ±12 dB, and a fader pulled right down (or not known) changes nothing. Cards show it as **−3 dB tonight**: tap to clear it (in the live scene that puts the person back to their saved level on the desk, after asking); **Clear all trims** under the scene title does everyone. Saving levels in the live scene makes them what is heard: those people's trims go. Trims are kept in `live.json` across a restart and start empty on a new day. Settings → General → **Mic levels** turns the recall off (on by default); with it off nothing is recalled and no trims change.

With the Dante input running (Build → Dante audio), each card has a level meter, a **REC** tag while the mic is being recorded, and "No signal — check the pack" when its pack sends nothing. While a scene is live, a line under the cues says whether the **next** scene's packs are all sending, or names the silent ones in amber so someone can check them before it starts. The backstage phones show "NO SIGNAL · CHECK PACK" or "● SENDING" next to each person. The top bar shows **Dante** (lime: audio coming in) and, while recording, a red **REC 0:42:13** pill (amber when something needs a look) that opens the Recorder. With no Dante input nothing that needs audio is shown.

**Build mode**: the scene's cast (add / remove), the cue grid (rows = cues, columns = cast, ON / OFF cells, effect and trigger columns, add / reorder / delete), characters (name, male / female placeholder, photo upload, default mic, colour), effect presets, Dante audio, and **Import scenes from LiveStage**.

**Settings** (the gear right of Build, `#settings`): **General** (show name and LiveStage import, this computer, mic levels recall, network control (OSC), Shader video recorder, app version and updates, log), **Desk & mics** (`#settings/desk`: desk connection, the dry run / dLive desk switch, the mic → desk input table, add mic) and **Backstage** (`#settings/backstage`: QR code, cloud sync). The top bar's **dLive** pill opens Desk & mics; the **Video** pill opens General. Old `#build/desk`, `#build/backstage` and `#build/settings` links land on the same pages.

## Rules the app follows

- A cue lists who is live; everyone else in the scene's cast is muted. Mics not in the cast are left alone (the stray banner shows them).
- Applying a cue mutes first, then (only when the scene goes live) sets saved levels, then effects, then opens mics: a mic the cue mutes is muted before its fader moves, and a mic it opens has its level first. Activating another scene also mutes the previous scene's mics that the new one does not use and clears their effects. Someone live in both scenes on the same mic has their fader moved while open, as an engineer would at the change.
- Saved levels that cannot be written while the desk link is down wait like mutes and go out when it is back (mutes first, then levels, then unmutes); so do recalled levels written in the 20 s before a link was found dead.
- **End scene** mutes the active scene's mics and clears effects. **MUTE ALL** mutes all 12. Both write the mutes at once (nothing waits on fades or the network) and fire on the button's press, not its release; MUTE ALL goes over the WebSocket and over HTTP as well.
- **UNMUTE ALL** (in the live scene's header, next to End scene) is MUTE ALL's opposite for the scene on stage: it unmutes every cast member's mic in the live scene at once, whatever the current cue says, and leaves every other mic alone (`scene.unmuteAll`, MCP `unmute_scene`). It shows only on the live scene, is smaller than End scene, and fires on click (not on press), so a slip never opens every mic. It is not in the top bar, which is full at 1600 px wide. Effects stay as they are; the next cue (or `restore`) puts the cue's mics back.
- A backstage mic swap in the live scene re-applies the current cue so the right people stay live, and mutes a mic nobody in the scene wears any more.
- Effects: each preset is a list of sends from the mic's channel into FX sends at a dB level, with fade in / out. Amount: Light −10 dB, Medium as set, Full +6 dB (clamped to +10). Fades step the send level about 20 times a second. Clearing puts each send back to the level it had before the effect took it (remembered, also across a restart; −∞ if unknown).
- On connect the app asks the desk (read-only) for the names and mutes of the 12 mic inputs, and the names / mutes / faders of the FX sends, returns and DCAs the presets use, and the send levels. Build → Effect presets warns when a return is at −∞ or a DCA is muted (on the show desk FX return 3 "DELAY" was parked at −∞ and DCA 10 "FX" muted: the effect is then silent).
- **Dry run** (the default on a fresh install): nothing is sent; the screen plays the desk. Switch to "dLive desk" in Settings → Desk & mics (or click the **dLive · dry run** pill in the top bar).

## Dante audio and the recorder

### The input

The mics' audio reaches this computer through **Dante Virtual Soundcard** (DVS): the dLive's Dante card sends the radio mics, Dante Controller routes them to this computer, and DVS shows them as an ordinary audio input (Core Audio on a Mac, WDM on Windows). StageMics only listens: nothing in this section ever writes to the desk.

1. Install DVS and start it with at least as many channels as there are mics, at 48 kHz.
2. On the dLive, patch each radio mic to a Dante output from its **input socket / preamp** (or a direct out that does not follow the mute), so StageMics hears a pack while it is muted. The recorder does the muting itself.
3. In Dante Controller, route those outputs to this computer's DVS channels, in mic order if possible.
4. Build → **Dante audio**: choose *Dante Virtual Soundcard*, pick the device, and set each mic's Dante channel (default: mic n on channel n; "Number them in order" from any first channel). Leave one empty for a mic that is not on Dante.

The sample rate is whatever DVS runs at (StageMics never changes the Dante clock). **Test signal** is a pretend feed (a tone per channel that comes and goes like speech) for trying everything without a desk; "pack off" on a mic makes it silent. On a Mac the app needs microphone access (System Settings → Privacy & Security → Microphone; the installed app has the usage text). An unsigned build may ask again after an update. When every channel is pure digital silence the Dante page says so (DVS stopped, or no permission).

How it reads the device: `stagemics-audio` (native/audio, Rust with cpal) ships next to `mics-server` and is started by it with the Dante channels it needs. It copies them out of the audio callback into a lock-free ring (about 5 s) and streams them to the service over stdout. If it stops (DVS restarted, device unplugged) or nothing arrives for 2 s, the service starts it again with back-off (1 s … 10 s). Lost audio is counted, never hidden.

**No signal**: a mic whose level stays below −70 dBFS (Build → Dante audio → No signal) for 2 s has no signal. A receiver whose pack is off sends digital silence; a pack that is on sends at least room noise. **The Dante feed follows the desk's mutes** (on by default): when Dante comes from Direct Outs that follow the mute, a muted mic is silent whatever its pack does, so only live mics are judged (a muted one shows nothing rather than "No signal"), and there is no next-scene check (look at the desk meters). Turn it off once Dante comes before the mute (dLive I/O → Tie Lines from the mic sockets, which split straight after the preamp): every pack is then heard all the time and the next scene's silent packs are named.

**Always recorded**: channels the recorder keeps the whole time, whatever the mutes (a reference mix for the editor, audience mics). Build → Dante audio → Always recorded.

### Recording

Recorder tab → **Record**. The rules:

- One track per **character**, for the whole recording. A mic is written only while it is live, as the desk reports it (cues, buttons, OSC, someone on the surface: all the same); muted time is silence.
- The audio goes to whoever wears that mic in the live scene, so when Mary moves from pack 1 to pack 3 between scenes her audio stays on Mary's track. A mic that is live with nobody in the scene's cast on it (a stray, or no scene active) goes to a "Mic n" track.
- 100 ms before an unmute and 250 ms after a mute are kept (Recorder settings), so the first and last syllable survive a late mute. Opened again within those 250 ms, the same stretch just carries on.
- On disk a recording is made of **segments**: one mono 24-bit WAV per stretch of one mic, from when it opens to when it is muted, the scene changes or the person on it changes. Each is finished (sizes written, synced) as it closes; open ones get their sizes written every 2 s and are synced every 6 s, and `session.json` (what is where on the timeline) is replaced atomically on every change. If the disk stops taking data (256 MB of audio waiting), the recording is closed with an error on the Recorder tab rather than filling the memory: the mics never go down with the recorder.
- The **Recorder** tab says at a glance whether it is working: the time, *Recording: 3 tracks going to disk · last write 0.2 s ago* (or exactly what is wrong), who is being written right now, a lane per track showing where there is sound, the disk space, and warnings (no audio coming in, a slow disk, low space, mics without a Dante channel). **Mark** drops a marker the editor sees.
- **A recording only ends when you press Stop.** If the app stops while recording (crash, power, quit), the open segments are repaired from what is on disk at the next start, and if that is within 10 minutes the recording carries on on the same timeline, with silence (and a marker) for the time it was away. Older ones are just closed ("closed after a stop"). The same goes for the audio stopping mid-show: the recording waits and goes on when it is back, placed by the clock.
- The app does not install an update while recording.

The timeline is in samples of the Dante feed from when Record was pressed, so every track is sample-aligned with every other. After the input restarts, the new stretch is placed by the computer's clock.

### Export (for the video editor)

On a recording in the Recorder tab:

- **Export full show**: one WAV per person, every one exactly as long as the recording, silent where their mic was muted. They all start together: put them at the same point on the timeline.
- **Every scene**, or **One scene…**: the same, cut to each time a scene was live (a scene run twice gives "take 1", "take 2"). Only that scene's people.
- *One file per radio mic instead*: one file per mic, whoever wore it.

Files are mono 24-bit Broadcast WAVs whose time stamp is the time of day they start (for syncing to camera timecode). Where a track goes from silence to sound or back there is a 10 ms fade, so nothing clicks. Each folder has `markers.csv` (scenes, cues, marks, gaps with times) and `About these files.txt`. You can export while recording: scenes that have ended are complete.

```
StageMics Recordings/2026-10-26 19.02 Joseph/
  session.json              tracks, segments (start, length in samples), scenes, markers
  segments/0007 Mary (mic 3).wav …
  Export/Full show/01 Mary.wav, 02 Joseph.wav … markers.csv, About these files.txt
  Export/Scene 7 - Gabriel at the Well/…
```

A WAV holds about 8 hours of mono 24-bit at 48 kHz; export scenes for anything longer.

## Show files

Settings → General → **Show file** saves the whole show as one `.stagemics.json` file in **Documents/StageMics Shows** (`show.export`): characters with their photos, scenes with cast, backstage mic changes and cues, effect presets, the mic → desk input and Dante table, the music-panel channels, the recorder's always-on tracks, and the desk's address for reference. **Open a show file…** on another computer (`show.import`, uploaded to `POST /api/show/import`, up to 64 MB) shows what is in it, asks, keeps the current show in `backups/`, and replaces it. It is refused while recording or while a scene is live, never reaches the desk, and takes the file's desk address only when asked, and then in dry run. A plain StageMics `show.json` opens too; a LiveStage file is sent to Import scenes from LiveStage. This computer's settings (desk mode, Dante device, Shader link, recordings folder) stay as they are.

**Show presets.** Settings → General → **Show presets** keeps named versions of the whole show inside the app (`show-presets/` in the data folder, the same content as a show file, photos included): **Save current show** before a rehearsal, **Recall** to put the show back exactly as it was then (casts, mics per scene, cues, levels, characters). Recall works like opening a show file: it asks, keeps the current show in `backups/`, is refused while recording or while a scene is live, and never reaches the desk. Commands `showpreset.save` / `.list` / `.recall` / `.remove`; MCP tools `save_show_preset`, `list_show_presets`, `recall_show_preset`.

## Shader video recorder

Shader (the camera app, `~/Documents/Projects/shader`) records the cameras. StageMics sends it a marker at every **scene start** and **scene end**, and at every **Mark** (Recorder tab, or Settings → General → Send a test marker), so the video editor finds each scene in the footage. The contract both apps follow is Shader's `docs/stagemics-markers.md`; the sender is `app/server/shader.ts`, and `pnpm fake-shader` is a pretend Shader to try it with.

- **Turn it on** in Settings → General → Shader video recorder: the Shader computer (`127.0.0.1` when it is this one), its port (9202) and the pairing key Shader shows. A **Video** light in the top bar then says *REC* (Shader is recording and has every marker), *not recording*, *N waiting* or *not answering*.
- **HTTP JSON**, StageMics is the client. Every 2 s it asks `GET /recorder/v1/session` (the heartbeat: which take is recording), measures the clocks with `POST /recorder/v1/clock/probe`, and posts each marker to `POST /recorder/v1/sessions/<take>/events`, one at a time in order.
- **Each marker** has a fixed id, the time it happened on this computer's clock and the measured offset to Shader's clock (so it lands on the right frame even when the two computers' clocks disagree), the scene's id, number and name, the cue and the cast with their mics, and the position in StageMics' own Dante recording when one is running. Going straight to the next scene sends the old scene's end, then the new scene's start, at the same moment.
- **Nothing is lost or doubled**: markers are written to `shader-link.json` before they are sent and retried, byte for byte, until Shader answers saved or duplicate. A restart in the middle of a scene does not send it again.
- **A marker belongs to the take that was recording when it happened**, never to a later one. While Shader is not recording, scene changes are not sent (the card lists them as *not sent*). When a take starts in the middle of a scene, Shader gets that scene with its real, earlier start time (`alreadyLive`).
- It only reads what is live: nothing here reaches the desk.
- **Pairing without a key to paste** (`docs/SHADER-STAGENET.md`, `app/server/shaderPair.ts`): the card lists the Shaders on the show network. **Request connection** (or a typed IP) sends StageNet `pair?` with a 4-digit code; when someone at Shader answers Allow, its `pair` reply carries the key, the recorder port and what it allows (`can`), and the link is stored and switched on (`shader.pair`). A Shader that asks instead is shown with the same code and Allow / Deny (`shader.answer`); nothing is approved on its own. The paired Shader's StageNet id is kept (`peerId`) and its new address followed. The key is never logged, announced, put in status, MCP results or show files, and the screens only learn that one is set. Pasting the key still works.
- **Starting a recording** (`shader.start`, MCP `shader_start_recording`), only when Shader allowed it (`can` includes `record`): when a scene goes live while Shader is connected and not recording, the scene goes live first and then the screen offers to start, with Shader's cameras (`GET /recorder/v1/inputs`, its defaults ticked) and a take name "<show> · <date>"; Not now, or Don't ask again tonight (`shader.dismiss`). **Start recording…** on this card and in the Video light's menu does the same at any time. `POST /recorder/v1/recordings/start`; Shader runs its own pre-flight, and its refusals are shown as they are (not allowed, no signal, disk). The live scene's marker then follows into the take with its real start time. There is no stop from StageMics.
- Every connection screen (Network control, this card, Desk & mics, Show network) starts with **This computer**: its address on the show network and the ports others need (OSC, HTTP, StageNet).

## Desk setup

StageMics stays in **dry run** (it sends nothing to the desk) until someone chooses **dLive desk** in Settings → Desk & mics. Before that:

1. **Find the MixRack's address.** On the Surface press **MixRack → Config → Network**. That page shows the MixRack's IP address (factory default 192.168.1.70, mask 255.255.255.0; 192.168.1.70 on the show network). The Surface has its own address on its Surface setup Network page (factory default 192.168.1.71): StageMics talks to the **MixRack**, not the Surface.
2. **Give this computer a wired address in the same range**, e.g. 192.168.1.50, mask 255.255.255.0, on the cable to the desk network.
3. **MIDI on the desk**: Utility → Control → MIDI. MIDI over TCP on port 51325 (no login; 51327 is TLS and is not used), base MIDI channel 12 on the show desk. The app spreads over channels N…N+4 as in `shared/dlive.ts`.
4. In **Settings → Desk & mics** set the MixRack address, port 51325 and base channel 12, then choose **dLive desk** (it asks first). The **dLive** pill in the top bar turns lime when it is connected; click it any time to get back to this page.

**Test connection** (next to the address, works in dry run) opens a TCP connection to the address and port and closes it at once, sending nothing, so the desk never notices. It says whether something answers (with the time it took), or why not: *refused* (the MixRack is there but MIDI over TCP is off), *timeout* or *no route* (cable, or this computer is not in the desk's range). It also lists this computer's addresses and says whether one is in the same range as the desk. The same check is the `desk.test` command and the MCP tool `test_desk_connection`. If the desk does not answer after choosing **dLive desk**, the page says so in red with what to check, and keeps trying on its own.

Mic k is desk input 76 + k by default (inputs 77–88, named Drama1 … Dram12 on the show desk). **Detect from desk** reads the names of inputs 1–128 and maps mics by names like `Drama 3`, `Drama3`, `Dram12`, `Radio 4`, `RF5`, `Mic 6`.

### Desk channel names after the cast

Off by default; Settings → Desk & mics → **Desk channel names** (`settings.deskNames {on}`, MCP `desk_names_follow_cast`). While on and connected to the desk (never in dry run), each mic's input on the dLive is named after who wears it in the live scene, 8 characters ("Innkeeper" → "Innkeepe", "King Herod" → "KingHero"), the moment a mic changes hands; a mic nobody in the scene wears gets the desk's own name back. Mutes and levels are never touched.

- Before a channel is first renamed, its own name (as the desk reported it) is written to `desk-names.json` in the data folder with the desk's address, so it survives a crash or a restart.
- **Restore the desk's names** (`desk.restoreNames`, MCP `restore_desk_names`) writes them back, deletes the file and turns renaming off. It needs the same desk connected.
- A rename made on the surface stays until that mic changes hands; a desk scene recall or a reconnect makes StageMics write the cast's names again.
- "Detect from desk" reads mic numbers from the desk's names (Drama1…): restore the names before using it.

## Show network (StageNet)

StageMics, LiveStage and StageLight find each other by themselves: no addresses to type. The protocol is `shared/stagenet.ts`, the same file in all three repositories: every app broadcasts a small `here` (name, app and version, computer, addresses, ports, protocol versions, show name, show machine or not, busy, links) on UDP 1449 every 2 s to every IPv4 network it has, and answers `who`, `ping` and (LiveStage) `outline?` on a port of its own. A UDP broadcast was chosen over Bonjour because every switch floods it within the VLAN, managed or not (no IGMP snooping, querier or mDNS reflector to get wrong), it needs no library in Node or Rust, and 5353 belongs to the Mac's mDNSResponder. Like Bonjour it stays in one subnet: **Ask this address** reaches a computer on another one. Discovery is read-only.

Settings → General → **Show network** lists every app seen with version, show, show-machine badge and its links (→ dLive, → StageMics…, green when answering), and **Test the link** (`network.test`): a ping round trip, plus StageMics' `/api/ping` or LiveStage's running order. Nothing reaches a desk. **This computer is called** sets the name others see (`network.name`; saved in `stagenet.json` in the data folder with this install's id, never in the show). StageMics announces itself as a *show machine* when it is connected to a real desk (not dry run), and *busy* while a scene is live or it records. While Manual takeover is on it says so (`takeover: true`, status "MANUAL TAKEOVER · …"), so LiveStage and the others show it.

Settings → Desk & mics lists the other StageMics with the desk each uses: **Use 192.168.1.70:51325** copies an address instead of typing it, and a red line warns when another StageMics is already connected to the same desk.

### Moving a show between computers

**Send my show** (`peer.sendShow`) on a StageMics in the list, or **Get its show** (`peer.getShow`). One click on each side, always: a show leaves a computer only when someone there says so, and replaces another only when someone at the receiving computer answers **Open this show** after seeing what is in it (scenes, cues, characters, photos). The answer is `show.import` with the same rules as a file: the current show goes to `backups/`, refused while a scene is live or recording (refused at once, the sender is told), the desk is never touched and the receiver keeps its own desk address. The other side's status shows under the list (waiting, opened, said no, could not open it).

On the wire (`app/server/peers.ts`): `POST /api/peer/offer` (the show file, up to 64 MB) and `POST /api/peer/request` put a question on the operator screen (`peer.answer`) and nothing else; `GET /api/peer/offer/<id>` / `request/<id>` tell the asking side what became of it. They answer private or same-network addresses only, never a request from a web page (Origin), one waiting offer at a time and one offer every 3 s per computer; questions expire after 3 minutes. The operator screen and the API stay this-computer-only as before.

## Import from LiveStage

Build → Import scenes from LiveStage:

- **This computer's LiveStage show**: `~/Library/Application Support/org.salvation.livestudio/project.json` (`%APPDATA%\org.salvation.livestudio\` on Windows).
- **LiveStage on &lt;computer&gt;** (one button per LiveStage on the show network, this computer included): asks the open app for its running order over StageNet (`outline?`, read-only; `import.livestage {from: network, peer}`). No agent bridge or MCP server needed, and it works from another computer.
- **LiveStage while it runs (agent bridge)**: shown only when the bridge runs on this computer; asks the open app over its agent bridge (port 1431, the token in `~/.salvation-live/agent-1431.token`) with the read-only `list_scenes` and `status` commands only. Needs LiveStage's MCP server running (it hosts the bridge).
- **A show file**: `project.json`, or `show.json` from a `.slshow` package, picked in the browser; or a path to a file or a `.slshow` folder.

Scene ids are LiveStage's (`scene_…`), codes are LiveStage's display numbers (`7`, `2.1`, the same rule as `src/core/groups.ts`). Re-importing merges: scenes that still exist keep their cast and cues (name and code updated), new scenes are added, scenes LiveStage no longer has are marked "Gone from LiveStage" and kept until you delete them. The first real import removes the demo scenes; characters stay.

## OSC protocol (UDP 1451)

Defined in `shared/soundProtocol.ts`. Every argument is a string or int32; commands set a state, never toggle, so sending twice is harmless. `who` is a mic number (`"3"`), a character id or a character name (case-insensitive); a character resolves to their mic in the active scene (else the selected scene, else their default mic). Scene ids are LiveStage scene ids (codes and names work too).

| Address | Arguments | Does |
| --- | --- | --- |
| `/sound/scene/select` | s:sceneId | Show the scene on the operator screen; no mic changes |
| `/sound/scene/activate` | s:sceneId | Activate the scene and apply its first cue |
| `/sound/scene/end` | | Mute the active scene's mics and leave it |
| `/sound/cue/go` | s:sceneId i:cue (1-based), or s:cueId from the catalog | Apply exactly that cue (a cue id stays right when cues are added or moved) |
| `/sound/cue/next` | | Apply the active scene's next cue |
| `/sound/mic` | s:who i:live (1/0) | Set one mic live or muted |
| `/sound/fx` | s:who s:preset ("none" clears) [s:amount] | Voice effect on one mic |
| `/sound/restore` | | Re-apply the active cue |
| `/sound/panic` | | Mute every mic |
| `/sound/ping` | i:version | Answer with `/sound/hello` |
| `/sound/catalog` | [i:replyPort] | Send the catalog (below) to the sender's address, at replyPort when given |

Replies go to the address and port of the last `/sound/ping`:

| Address | Arguments | When |
| --- | --- | --- |
| `/sound/hello` | i:protocolVersion s:appVersion i:deskConnected i:catalogRevision i:manualTakeover | After a ping. The revision changes whenever a scene or cue does: ask for the catalog again. manualTakeover is 1 while StageMics ignores remote show commands (they are still logged) |
| `/sound/state/mic` | i:mic s:name i:live | Whenever a mic changes, from any source (cue, operator, the desk surface) |
| `/sound/state/cue` | s:sceneId i:cue (0 = none) | Whenever the active cue changes |

**The catalog** (protocol 2) is how LiveStage picks StageMics' own scenes and cues instead of mapping its own: one small message per item, in order. `/sound/catalog/begin` i:revision i:scenes i:cues; then per scene `/sound/catalog/scene` s:sceneId s:code s:name i:cues, its `/sound/catalog/alias` s:sceneId s:liveStageSceneId (the LiveStage scenes a top-level scene stands for), and its `/sound/catalog/cue` s:sceneId i:cue s:cueId s:label; then `/sound/catalog/end` i:revision. It is complete when the counts in `begin` all arrived (UDP can drop one: ask again). Store the scene id and cue id, show the names.

Bundles are accepted. Errors (unknown scene, no such cue) are logged, not answered.

## Backstage mic check

The phone page (`/backstage`): two chips at the top, **LIVE** (the scene on stage) and **NEXT** (the scene to check now), each with a tick when it is checked; tapping one makes the phone follow it. By default the phone follows NEXT, so when the operator takes a scene live the phone moves on to the following one by itself, buzzes and shows "Next up: scene … Check the mics." The arrows browse any scene (the phone then stops following until a chip is tapped). The scene's cast is listed with their mic numbers; tap the big number for a 1–12 grid showing who holds each (offstage holders dimmed), pick one to assign (swaps if a cast member had it), and **All good** confirms the scene.

**Mic checks without the radio.** A check records who, when, and exactly which person was on which mic (the phone sends the list it was showing). It counts only while the scene still matches: a mic swap clears it, and a change to the cast or a default mic turns it amber ("changed since the check"). The operator sees a lime tick next to each checked scene in the scene list and "Backstage checked · name · time" under the scene title. NEXT normally follows the running order (the scene after the live one that has a cast); **Send to backstage as next** on any scene points the phones at it instead (it stays until that scene goes live), and **Ask to check again** clears a check. Workflow: while scene N runs, backstage checks N+1; the operator sees the tick before taking it. A change goes to the Sound app at once and updates that scene's mic mapping; the operator can undo it in Build ("Everyone back on their usual mic"). In Build each cast member's **MIC n** under their name is a picker: choose another mic for that scene (whoever wears it gets theirs, a swap, the same `assign` backstage uses; "· this scene" marks a mic that differs from their usual one).

The QR code (top bar button, or Settings → Backstage) encodes the page's address. Two sync modes, chosen there:

### 1. Local network (default, real time)

The QR code is `http://<this computer's LAN address>:1450/backstage`. If the computer has several addresses, pick the one the phones' Wi-Fi is on. Phones talk to the service over a WebSocket.

### 2. Cloud (when the Wi-Fi is down and phones use mobile data)

Firebase **Realtime Database** over REST and server-sent events (no SDK). The Sound app signs in anonymously, claims `/sound/<showId>/<joinKey>/owner`, mirrors what the page needs to `…/show` (scenes, casts, characters with a 64 px photo thumbnail, no full photos), and streams `…/backstage` (`assign/<scene>/<character> = mic`, `stamp/<scene>`, `checked/<scene>`). Per scene the newer change wins. The same backstage page works from a static host: the QR code carries the database URL, the public API key, the show id and the join key in the URL's `#c=…` (the part after `#` is never sent to the web server); the page signs in anonymously and talks straight to the database.

The rules (`firebase/database.rules.json`): nobody can read or list `/sound` or `/sound/<showId>`; a signed-in user who knows a path `/sound/<showId>/<joinKey>` (join key ≥ 20 characters, 24 random base64url by default) can read it and write only `backstage` (mic numbers 1–32, timestamps, `{by, at}` checks); only the owning Sound app can write `show`, and `owner` can be set once. **New key** in Settings → Backstage cuts off old QR codes.

#### Setting up cloud sync (you do this; nothing is deployed by the app)

1. In the Firebase project (the same one as LiveStage's cloud sync works): **Build → Realtime Database → Create database**.
2. **Authentication → Sign-in method → Anonymous: enable.**
3. Publish the rules: paste `firebase/database.rules.json` in Realtime Database → Rules, or `cd firebase && npx firebase-tools deploy --only database --project <project>`. (This does not touch the Storage rules.)
4. Host the backstage page: `pnpm ui:build`, then host the contents of `app/dist/` (only `backstage.html` and `assets/` are needed). `firebase/firebase.json` already has the Firebase Hosting setup (it hosts `app/dist` without the operator screen, together with the mic chart): `pnpm micchart:deploy <project>` builds and deploys it with the rules (see [Mic chart](#mic-chart) before you run it). The page URL is then `https://<project>.web.app/backstage.html`.
5. In the Sound app, Settings → Backstage → Cloud: paste the web config (`const firebaseConfig = {…}`, it needs `apiKey`, `projectId`, `databaseURL`), set **Hosted page** to the URL from step 4, and switch the mode to **Cloud**. The QR code then points at the hosted page.

Until a hosted URL is set, the cloud QR code uses this computer's address (handy for testing, useless without the LAN).

#### Trying cloud mode without a project

```bash
pnpm emulator   # Firebase Auth (9099) + Realtime Database (9000) emulators with the rules (Java 11+)
```

Then in Settings → Backstage → Cloud set Project `demo-mics`, any API key (e.g. `fake-api-key`), Emulator host `127.0.0.1`, and switch to Cloud. If ports 9000 / 9099 are taken, run the emulators on others and write the host as `127.0.0.1:<database port>:<auth port>`.

## Backstage notes

A page for the crew at `http://<this computer>:1450/backstageNote` (any case; QR code and link in Settings → Backstage → **Backstage notes**): every scene in running order, cast or not, with who is on which mic and one note per scene ("Quick change after: Mary's pack to Anna", "New batteries"). The live scene is green and the page opens on it (else on NEXT) and follows the show; *With notes* hides scenes without one. Anyone on the show network with the page can write: a note is saved a moment after typing stops and when the box is left (`scene.note`, a backstage command, up to 4000 characters; empty clears it), kept in the show (so in show files and show presets) and appears on every open copy at once. The operator writes the same note in Build under the cast. It uses the same feed as the backstage phones (`lineup` in the backstage view); agents use `scene_note`, and `scenes.list` includes each note.

## Green room display

A page for a TV in the green room, served by StageMics on the show network: `http://<this computer>:1450/greenroom` (the address is on the Green room card, Settings → Backstage). Nothing to sign in to and nothing it can change. Double-click it for full screen; the cursor hides after 3 s, and it keeps the screen awake where the browser allows.

- **What it shows**: *On stage now* (the live scene: code, name, cast with photo, actor and mic) and *Up next* (the scene after it in the running order, scenes without a cast included, so "Intermission" shows too). Between scenes there is nothing on stage and *Up next* is the scene backstage checks next.
- **Non-speaking cast**: a character marked *Non-speaking* (Build → Characters) never wears a mic. Added to a scene, they are a walk-on (`walkOns` in the scene, not `cast`): the green room TV lists them with the rest of the scene, with no mic, while the mic screens, cues, the desk, backstage mic checks, the mic chart and the recorder never see them. Turning the flag on moves them out of every scene's mic'd cast into its walk-ons (refused while they are in the live scene's cast); off moves them back, with no mic.
- **Layouts**: *Lower third* (a band along the bottom, on stage left and next right; a cast too long for the line scrolls slowly along it), *Lower, all names* (`lowerAll`: the same band, a third of the screen tall, with everyone in both scenes shown at once and nothing scrolling: each cast wraps onto as many lines as it needs, both casts share one name size, the largest at which all of them fit, and the side with more people gets more of the width; 15 people on each side fit at about 21 px names on a 1080p screen; only a cast too big even at the smallest size scrolls up), *Half* (a panel down the right side, full height, about 38% wide: what is on stage (scene name only) above, the next scene with its cast below, one person per line, growing to fill the panel when there are few (readable across the room) and scrolling up when there are too many; the rest of the screen is left to the background; on a portrait screen it takes the bottom part), *Full screen* (for backstage to see who is coming next: the next scene fills the screen with big cards sized to fit its cast, one to three columns, and what is on stage is a slim strip on top; with *Show the next scene* off, the scene on stage fills it instead). A portrait screen stacks *Up next* under *On stage*. Everything is sized from the screen, so any TV, projector or monitor works.
- **Background** (behind the lower thirds and Half; Full screen is always dark): `#008000` by default; any colour; presets Dark, Black, Green `#008000` (the key green the show's video uses) and Blue (to key out) and White. Nothing on the picture is green and nothing is see-through (amber accents, solid panels), so a green key takes only the background. Photos are drawn as they are.
- **Switches**: show the next scene; who is in the next scene (off when the list is too long); mic numbers; photos; **actor names** (`showActors`, off by default: in every layout the actor who plays the part is the big name and the character is a small line under it; a character with no actor yet (Build → Library, "Played by", or the mic chart) shows its own name instead).
- **Who changes it**: the operator (Settings → Backstage → Green room display), the stage manager on the mic chart page opened on the show network (*Green room* tab, no sign-in), or an agent (MCP `greenroom_display`). One command, `greenroom.set`, which the backstage page is allowed to send; it only changes how the TV looks. Saved in settings (`greenroom`), per computer.
- **One feed, no extra server**: the TV, the mic chart's view-only page, its controls and the backstage phones all use the same WebSocket role (`/ws?role=backstage`) on the same port, one connection per page (`app/ui/src/lib/stageFeed.ts`). The backstage view carries a `greenroom` block (the look plus the scenes now and next); it is only rebuilt when the show, the live/next scene or the settings change, and only sent when it differs.

## Cast photos

A phone page for photographing the cast: `http://<this computer>:1450/photos#k=<key>`, opened from the QR code on the **Cast photos** card (Settings → General). Pick someone from the cast list (mic number and actor shown, sorted by mic), take their photo (the back camera opens; flip it for a selfie) or choose one from the phone's photos, check the square crop, save. The list shows who has a photo, *To do* / *Done* / *Everyone*, and "23 of 44 done"; a photo can be retaken.

- **Its own permission**: the page's API (`/api/castphotos`) answers the whole LAN, but only with the key from the QR code (sent as `X-Photo-Key`, compared in constant time) and never from a web page on another origin. It can read the cast and set a character's photo (`character.photo`, source `photos`), nothing else. The card can switch it off or make a new link (the old QR code stops working): `settings.photos {enabled?, newKey?}`. The key is made on first start and kept in `settings.json` (`photos`); the operator screen only sees `•`, plus the link.
- **Small before it travels**: the phone makes the 512 px square JPEG and the 64 px thumbnail itself (`app/ui/src/lib/photo.ts`, also used by Build → Characters), upright whatever the EXIF orientation, cropped nearer the top for portrait shots. A 12 MP photo never crosses the Wi-Fi.
- **Where photos go**: the data folder's `photos/` and into show files on export, like any character photo; never the repository. Retaking replaces the file (the old one is deleted).

## Mic chart

About 50 speaking roles share 12 body packs, handed from actor to actor between scenes. The mic chart is a hosted web page (`micchart.html`, same look as the app) where the team plans who wears which pack in each scene. StageMics **pushes** the show there and **pulls** the packs back; it never reads the database on its own, and never during a show.

**The page** (sign in with Google; only approved accounts get in). "Mic N" there is StageMics' mic N, which on this show is the desk's **Drama N** body pack for 1–12 (higher numbers are the handhelds; the Mic chart card in Settings lists which desk input each mic is, and Settings → Desk & mics changes it).

- **On the show network**: StageMics serves the same page at `http://<this computer>:1450/micchart` (the address is in Settings → Backstage → Mic chart), for an iPad or laptop on the show Wi-Fi. It answers `/__/firebase/init.json` with the Firebase web config and the open show, as Firebase Hosting would, so no link hash is needed. Opened this way it starts **view only, with no sign-in**: the Scene and Grid views built from the same feed the backstage phones use (who wears which mic per scene as StageMics has it now). **Edit** (top right) turns the Scene view into that scene's mics as slots: drag someone onto another mic (whoever is on it gets theirs, a swap: `assign`), or tap them and then tap a mic; drop them on *Take out of the scene* (or press their ×, which asks first) to take them out of the scene and its cues (`scene.leave`, refused while that scene is live: the operator does that from Build). These are the only changes the page can make, through StageMics, as the backstage page can; a mic change in the live scene reaches the desk at once. Adding someone to a scene stays in Build. The scene StageMics has live is green (Scene list and the Grid's header, with LIVE / NEXT) and the Scene view follows it. *Sign in to edit* switches that device to the full chart (Firebase, same sign-in and rules; the live highlight stays); *View only (live)* switches back. The operator's QR code (the dialog behind the QR button) has a **Backstage check / Mic chart** switch, so the crew can scan straight into this view.
- **Grid** (where the page opens): mics down, scenes across ("Scene 1", "Scene 2" … on top), each character in one colour all show, with an optional *Show photos*. Click a square to put someone from that scene's cast on that mic; drag a name to another square (mouse or finger; whoever had that mic takes the dragged person's old one); click a name for a menu to change their mic or take it off. Characters themselves come from StageMics' casts (add them there and push).
- **Scene**: like the operator screen. The scene list on the left looks like the operator's (code, cast avatars, LIVE / NEXT); pick a scene (grouped under the act headings); each cast member gets a card with their photo, name, **actor** (editable), a big **MIC** number to change, and the mic's movement worked out from the chart: *Mic 5 · collect from James (Scene 6)* (who had it last), *Mic 5 · give to Aunt Zipporah (Scene 15)* (who has it next), *already on* / *Keep* when it is the same person, and `***` (amber) when the other person is in the very next scene. Under it the operator's **note** ("Collect and change batteries, return back to Martha"), editable.
- **Sheet**: the producer's spreadsheet columns, Scene | Actor | Character | Mic | Collect from | Give to | Note, grouped by act, every cell editable.
- **Flags**: *mic shared in a scene* (two people on one mic, red), *swap with no time* (`***`: a mic worn by someone in a scene and by someone else in the very next scene, amber; a scene with nobody in its cast in between counts as time to swap), and *live without a mic* (someone a cue in StageMics makes live has no mic; V.O. and crowds that no cue opens are fine). On the producer's sheet the `***` marks are exactly these.
- **Handovers**: each mic's wearers through the show (`Jesse 1–3 → ⏱ Eliab 4`).
- **Print**: the sheet for backstage on white paper (landscape), then each mic's handovers.
- **Import sheet…**: an .xlsx (the "Mic Chart" tab is picked) or rows pasted from Excel / Google Sheets, columns Scene | Actor | Character | Pack | Note, with "ACT …" lines as headings. It brings in **actor names, notes and act headings**; packs stay as StageMics pushed them (rows whose pack differs are listed). Names match the scene's cast leniently ("Rabbi" for Rabbi Ezra, "Herald" / "The Herald", "Martha.", "Caleb (Shepherds)", "Deborah (Now Danny)" → Danny). Anything else is listed with a picker (that scene's cast, the same name in another scene, or anyone for the actor name only) or left out; nothing is guessed. The reader is `app/server/xlsx.ts` (no library).
- **Admin** (admins only): **People**, the Google accounts that may see and edit (tick *admin* for those who manage the list), and **Computers**, the StageMics computers that may push and pull.
- Changes save straight away and everyone sees them live. The line at the top says when StageMics last pushed and pulled and whether there are mic or actor changes StageMics has not pulled yet (notes and act headings stay on the chart only).

**In StageMics**: Settings → Backstage → **Mic chart** shows the page's address (keep it), the Firebase project (the one in the Cloud card), the last push and pull, **Push**, **Pull…**, and *Open the mic chart* (opens it on this show, with the project's public config in the link's `#c=…`).

- **Push** sends the show: scenes in running order (gone ones left out), casts, who each scene's cues make live, characters (name, 64 px photo, actor), what each mic is (the desk's name for its input once the desk has answered), and everyone's pack in every scene now. The chart's notes, act headings and actor names stay (StageMics' actor names are added). If the chart has mic or actor changes nobody pulled, it asks before replacing them.
- **Pull…** lists what would change ("Scene 4 · Eliab: pack 3 → 5", "Eli: played by Dcn. Jide") and asks; nothing changes until you say Pull. Each scene's packs become per-scene packs (`SoundScene.mics`, the same thing the backstage page's swap writes) wherever they differ from the character's usual pack, `0` = no pack in that scene; usual packs (`defaultMic`) are left as they are. Actor names go onto the characters (also editable in Build → Characters). Scenes whose packs change lose their backstage tick. Scenes and cast members the chart did not know keep their packs. Nothing is sent to the desk.
- Both are refused while a scene is live or the recorder runs (`micchart.push`, `micchart.pull` with `dryRun` first, `micchart.status`, `settings.micchart`; MCP `micchart_status`, `micchart_push`, `micchart_pull`).

**Who gets in, and how StageMics signs in.** The database rules (`firebase/database.rules.json`, `/micchart`) decide, not the page:

- People: a Google account whose verified e-mail is in `/micchart/access/people` (lower case, `.` written as `,`) may read and write the chart; one marked `admin` may also change the list and approve computers. Someone not on the list gets "Not approved" and the database refuses them anyway.
- StageMics: each computer signs in **anonymously** once (its own account, kept in `settings.json` → `micchart`, separate from the cloud backstage's) and is refused until an admin approves it. The first Push files a request (`/micchart/access/requests/<uid>`, with the computer's name) and says so; an admin clicks **Approve** under Admin → Computers, and the next Push works. No password or key is stored, and a stranger's anonymous account gets nothing. Removing the computer in Admin cuts it off.
- Pack numbers must be 1–64 whole numbers, stamps `{at, by}`, and nothing else can be written under a show.

Database layout (per show, `/micchart/shows/<showId>/`): `show` (name, mic count and labels, scenes with cast and who is live, characters), `assign/<sceneId>/<characterId> = pack` (no entry = no pack), `actors/<characterId>`, `notes/<sceneId>/<characterId>` (≤ 500 characters), `acts/<sceneId>` (a heading before that scene), `pushed`, `pulled`, `edited` (`{at, by}`, server time; `edited` = a mic or actor changed).

### Setting up the mic chart (the producer does this once; nothing is deployed by the app)

1. In the Firebase project (LiveStage's): **Authentication → Sign-in method**: enable **Google** and **Anonymous**. **Realtime Database** must exist (Build → Realtime Database).
2. Check what the project already has, because a deploy *replaces* both: **Realtime Database → Rules** (this file's `/sound` part is the cloud backstage; LiveStage's own copy, `livestage/firebase/database.rules.json`, has only that part, so deploying this one adds `/micchart` and keeps `/sound`), and **Hosting** (if the default site already hosts something, make a second site with `npx firebase-tools hosting:sites:create <project>-mics` and add `"site": "<project>-mics"` to `hosting` in `firebase/firebase.json`).
3. Deploy the page and the rules (one command):

   ```bash
   pnpm micchart:deploy <project>
   ```

   The page is then `https://<project>.web.app/micchart.html` (or the second site's address).
4. Make yourself the first admin (with your own Firebase login, so the rules do not apply to it; write the e-mail in lower case with `.` as `,`):

   ```bash
   npx firebase-tools database:set /micchart/access/people/name@gmail,com --data '{"admin":true,"at":0,"by":"setup"}' --project <project>
   ```

5. In StageMics, Settings → Backstage: paste the web config in the Cloud card if it is not there yet (the mode can stay Local), give this computer a name in the Mic chart card, and press **Push**. It asks to be approved: open the mic chart, sign in, Admin → Computers → **Approve**, then **Push** again.
6. Add the team under Admin → People.

To try it without a project: `pnpm emulator`, then the Cloud card as in [Trying cloud mode without a project](#trying-cloud-mode-without-a-project). *Open the mic chart* then opens this app's own copy of the page (`http://127.0.0.1:1450/micchart.html`), whose sign-in screen has a **Test sign-in** box (emulator only). Approve people with `curl -X PUT -H 'Authorization: Bearer owner' 'http://127.0.0.1:9000/micchart/access/people/test@example,com.json?ns=demo-mics-default-rtdb' -d '{"admin":true,"at":0}'`.

## Agents (MCP)

The app serves MCP itself at **`http://127.0.0.1:1450/mcp`** (streamable HTTP, stateless JSON, no key; this computer only unless the operator screen is allowed from others; requests from a web page on another origin are refused). Nothing to install: Settings → General → **Connect an agent** shows a message to paste to the agent, with the Claude Code command (`claude mcp add --transport http stagemics http://127.0.0.1:1450/mcp`), and says whether the endpoint answers. From a source checkout, `node app/mcp.ts` is the same tools over stdio (it talks to the running service's API; `SOUND_HTTP_PORT` to pick the port). Both use the one tool table in `app/server/mcpTools.ts`.

| Tool | Marks | Does |
| --- | --- | --- |
| `status` | read-only | Desk link, active scene / cue, every mic's live state as the desk reports it, effects, LiveStage and sync |
| `list_scenes` | read-only | Scenes with code, id, cast with mics, cue labels |
| `activate_scene` | live | Activate a scene (first cue, saved levels plus trims) |
| `cue_go` | live | Apply one cue |
| `next_cue` | live | Next cue of the active scene |
| `end_scene` | live | Mute the active scene's mics and leave it |
| `save_scene_levels` | | Save a scene's mic levels (each cast member's fader now, per character); reads the desk only |
| `clear_trims` | live | Forget tonight's trims (one character or everyone); anyone in the live scene with a saved level goes back to it |
| `mic` | live | One mic live or muted |
| `fx` | live | Voice effect on one mic |
| `panic` | live, destructive | Mute every mic |
| `scene.unmuteAll` | live | Unmute every cast member's mic in the live scene (refused when none is live) |
| `recorder_status` | read-only | Recording? Still writing (seconds since the last write), who is being written, the Dante input, disk space, warnings, exports |
| `start_recording` | | Start recording the show |
| `stop_recording` | destructive | Stop the recording (files kept) |
| `mark_recording` | | A marker at this moment |
| `list_recordings` | read-only | Recordings with length, tracks, scenes |
| `export_recording` | | Export one file per person: the show, every scene, or one scene |
| `audio_devices` | read-only | Audio inputs on this computer |
| `video_recorder_status` | read-only | The Shader link: connected, recording which take, markers waiting, the last markers and what happened to each |
| `mark_video` | | A marker in Shader's video recording at this moment |
| `export_show` | | Save the whole show as a `.stagemics.json` file |
| `import_show` | destructive | Open a show file in place of the current show (backed up first) |

## JSON API

All on `http://localhost:1450`, this computer only:

- `GET /api/ping`, `GET /api/status`, `GET /api/state` (show, runtime, settings, links, log), `GET /api/commands` (the command table).
- `POST /api/cmd` with `{"cmd": "...", "args": {...}}`, or `POST /api/<cmd>` with the args as the body. Answers `{"ok": true, "result": …}` or `{"ok": false, "error": "…"}` (400).
- `POST /api/photo/<characterId>` with `{"data": "data:image/jpeg;base64,…", "thumb": "data:…"}`.
- `GET /api/qr?text=…`: a QR code as SVG.

Every command (`app/server/spec.ts`) goes through `Engine.run()` in `app/server/engine.ts`: the operator screen, the backstage page, OSC, the API, MCP and the cloud all use the same handler, which validates, changes state, sends the desk its bytes and tells every screen.

## The pretend desk

`pnpm fake-dlive` (or `node scripts/fake-dlive.ts --port 51325 --host 127.0.0.1 --midi 12`) is a TCP server that speaks the dLive's MIDI over TCP: it keeps mutes, faders, names, colours and send levels, answers the "get" questions like the desk, logs every message, and relays every change to the other connected clients (so a second client can play someone on the surface). Seeded like the show desk: inputs 77–88 named Drama1 … Dram12 (muted), mono FX sends 2 "HALL" and 3 "DELAY", FX return 3 "DELAY" at −∞, DCA 10 "FX" muted. `kill -USR2 <pid>` prints its state. A client can take it off the network for a few seconds with `F0 7D 41 57 <seconds> F7` (not a dLive message): everyone is dropped and it comes back with its state as it was, like a cable pulled out and put back (`pnpm check` uses it).

## Safety notes

- A fresh install starts in **dry run**: nothing reaches a console until someone chooses "dLive desk" (and confirms the address).
- The app only ever writes mutes of the mic inputs, send levels from those inputs into the presets' FX sends, and faders: a mic's when the operator moves it (Show mode) or when a scene with saved levels goes live, an extra channel's when the operator sets it. It never sends names, colours or scene recalls. Save levels only reads.
- The Dante input, the signal alerts and the recorder only read audio; they never send anything to the desk.
- Everything else it sends is a question (names, mutes, faders, send levels), including a heartbeat every 4 s that notices a dead link within ~13 s and reconnects with backoff (0.5 s … 10 s). Mutes and unmutes written in the 20 s before a link was found dead may not have arrived, so they wait ("Waiting for the desk") and go out again when it is back. The same goes for effect send levels: an effect cleared (or set) while the desk is away is put right on the desk when it returns.
- The desk reports every change on every channel. Only the mics, the extra channels and what the effect presets use are followed; the rest is ignored, and the screens get at most one state update every 40 ms, so someone riding faders all show does not slow the operator screen.
- `SOUND_DESK_READONLY=1` lets you look at a live desk with only questions going out (mutes and sends are logged, not sent).
- The desk is shared with church services: the dLive's own scenes may change channel names or mutes; the app shows what the desk reports and does not fight it.

## Code

| File | What |
| --- | --- |
| `shared/dlive.ts`, `shared/soundProtocol.ts` | dLive bytes and parser; the OSC contract with LiveStage (shared, read-only for this app) |
| `app/server/model.ts` | data model, defaults, demo show, migrations (also used by the UI) |
| `app/server/logic.ts` | pure rules: who wears which mic, what a cue means, resolving `who` |
| `app/server/engine.ts` | the command handler, cue application, fades, desk events |
| `app/server/desk.ts` | TCP link with reconnect and heartbeat |
| `app/server/osc.ts` | OSC encode / decode and the UDP listener |
| `app/server/http.ts` | static files, API, uploads, WebSocket, access rules |
| `app/server/importer.ts` | LiveStage show files, packages, the agent bridge; merge |
| `app/server/cloud.ts` | Realtime Database mirror (REST + SSE) |
| `app/server/micchart.ts`, `micchartSync.ts`, `xlsx.ts` | the mic chart: conflicts, mic movements, the sheet import, the pull plan (pure, the page uses them too); push / pull over REST; a small .xlsx reader |
| `app/server/audio.ts` | the Dante input: the helper's packets, the test signal, restarts, meters, no-signal |
| `app/server/recorder.ts` | the recorder: gating by mutes, segments, crash repair and carrying on, export |
| `app/server/wav.ts` | mono 24-bit Broadcast WAV writing, size patching, repair |
| `native/audio/`, `scripts/build-audio.ts` | `stagemics-audio`, the capture helper (Rust, cpal), and its build into `src-tauri/binaries/` |
| `app/server/main.ts`, `args.ts`, `window.ts`, `store.ts` | wiring, options, app window, files |
| `app/ui/` | operator app (`index.html`: Show, Recorder, Build), backstage page (`backstage.html`), mic chart (`micchart.html`, Firebase SDK; on the show network view only, plus Edit for mic swaps), green room TV (`greenroom.html`, `src/greenroom/`), cast photos phone page (`castphotos.html`, at `/photos`) and backstage notes (`backstagenote.html`, at `/backstageNote`); `src/lib/stageFeed.ts` is the one show-network feed they share |
| `app/mcp.ts`, `app/check.ts` | MCP server, end-to-end check |
| `src-tauri/`, `scripts/build-sidecar.ts`, `scripts/release.ts`, `.github/workflows/release.yml` | the desktop app, the service executable, releases and updates ([RELEASES.md](RELEASES.md)) |
| `scripts/fake-dlive.ts` | the pretend desk |
| `firebase/database.rules.json`, `firebase/firebase.json` | Realtime Database rules for the cloud backstage and the mic chart; Hosting for both pages |
