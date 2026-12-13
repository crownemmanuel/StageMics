// The MCP tools, one table for both ways an agent can reach StageMics: the app itself at
// http://127.0.0.1:1450/mcp (http.ts, nothing to install), and the stdio server `node app/mcp.ts`.
// Each tool is one command of the engine's table (spec.ts), so agents go through the same handler as
// the operator screen. No imports: the service bundles this file.

type Json = Record<string, unknown>;
export interface Tool {
  description: string;
  command: string;
  params: Json;
  required?: string[];
  readOnly?: boolean;
  live?: boolean;
  destructive?: boolean;
  map?: (a: Json) => Json;
}

const who = { type: ["string", "integer"], description: "Mic number (3), character id, or character name (case-insensitive). A character resolves to their mic in the active scene." };
const scene = { type: "string", description: "Scene id (LiveStage's scene_…), code (7, 2.1) or name." };

export const SOUND_TOOLS: Record<string, Tool> = {
  status: { readOnly: true, command: "status", params: {}, description: "Desk link (connected / dry run / offline), the active scene and cue, every mic's live state as the desk reports it, effects, LiveStage and sync status. Start here." },
  list_scenes: { readOnly: true, command: "scenes.list", params: {}, description: "Scenes in running order: code, id, name, cast with mics, cue labels, which is live / next for backstage, and the backstage mic check (ok = checked these exact mics, stale = changed since, none)." },
  activate_scene: { live: true, command: "scene.activate", params: { scene }, required: ["scene"], description: "Make a scene active and apply its first cue: its cast's mics go live or muted as the cue says; mics of the previous scene that this one does not use are muted. Cast members with saved levels get them, plus tonight's trim (later cues leave faders alone)." },
  cue_go: { live: true, command: "cue.go", params: { scene: { ...scene, description: "Scene (default: the active scene)." }, cue: { type: ["integer", "string"], description: "1-based cue number, cue id, or cue label." } }, required: ["cue"], description: "Apply exactly one cue's mic and effect state." },
  next_cue: { live: true, command: "cue.next", params: {}, description: "Apply the active scene's next cue." },
  save_scene_levels: { command: "scene.saveLevels", params: { scene }, required: ["scene"], description: "Save the scene's mic levels: each cast member's fader as the desk reports it now, per character. They are set again (plus tonight's trim) whenever the scene goes live. Reads the desk only; nothing is heard." },
  clear_trims: { live: true, command: "trims.clear", params: { character: { type: "string", description: "Character id or name; leave out for everyone." } }, description: "Forget tonight's level trims (how far the operator moved someone from their saved level, carried into later scenes). Anyone in the live scene with a saved level goes back to it on the desk." },
  end_scene: { live: true, command: "scene.end", params: {}, description: "Mute every mic of the active scene, clear its effects and leave it." },
  mic: { live: true, command: "mic", params: { who, live: { type: "boolean", description: "true = live (unmuted), false = muted." } }, required: ["who", "live"], description: "Set one mic live or muted on the desk." },
  extra: { live: true, command: "extra", params: { extra: { type: ["string", "integer"], description: "Extra channel name (Dante 1), id, or desk input number." }, live: { type: "boolean" }, db: { type: ["number", "null"], description: "Fader in dB; null = off." } }, required: ["extra"], description: "Show-wide extra channels such as the Dante music players: mute / unmute and set the level." },
  level: { live: true, command: "level", params: { who, db: { type: ["number", "null"], description: "Fader in dB: 0 = unity, +10 max, null or ≤ −54 = off." } }, required: ["who", "db"], description: "Set one mic's fader level on the desk." },
  fx: { live: true, command: "fx", params: { who, preset: { type: "string", description: "Effect preset name or id, or 'none' to clear." }, amount: { enum: ["light", "medium", "full"], description: "Default: the current amount, else medium." } }, required: ["who", "preset"], description: "Put a voice effect on a mic (fades its FX sends), or clear it." },
  set_next_scene: { command: "scene.next", params: { scene: { type: ["string", "null"], description: "Scene id, code or name; null = follow the running order again." } }, required: ["scene"], description: "Tell backstage which scene to mic-check next; their phones move to it." },
  ask_recheck: { command: "scene.recheck", params: { scene }, required: ["scene"], description: "Clear a scene's backstage mic check so the crew checks it again." },
  panic: { live: true, destructive: true, command: "panic", params: {}, description: "MUTE ALL: mute every mic at once." },
  unmute_scene: { live: true, command: "scene.unmuteAll", params: {}, description: "UNMUTE SCENE: unmute every cast member's mic in the live scene at once, whatever the current cue says. Refused when no scene is live. Only when the operator asked: every mic in the scene is heard." },
  recorder_status: { readOnly: true, command: "rec.status", params: {}, description: "The show recorder: is it recording and still writing to disk (seconds since the last write), who is being written right now, the Dante input, disk space, warnings, exports in progress." },
  start_recording: { command: "rec.start", params: { name: { type: "string", description: "Name for the recording (default: the show name and time)." } }, description: "Start recording the show: one track per character, written only while their mic is live on the desk; muted time stays silent." },
  stop_recording: { destructive: true, command: "rec.stop", params: {}, description: "Stop the recording. Its files are finished and kept. Do not use during a show unless the operator asked." },
  mark_recording: { command: "rec.mark", params: { label: { type: "string", description: "What happened (e.g. 'Mary's mic rubbing')." } }, description: "Put a marker in the recording now; it shows in the export's markers.csv for the video editor." },
  list_recordings: { readOnly: true, command: "rec.sessions", params: {}, description: "Recordings on this computer: id, name, length, who has a track, which scenes ran when." },
  video_recorder_status: { readOnly: true, command: "shader.status", params: {}, description: "The link to Shader's video recorder: connected or not, whether Shader is recording (which take), scene markers still waiting to be saved, and the last markers with what happened to each (saved, duplicate, waiting, skipped because Shader was not recording, rejected)." },
  mark_video: { command: "shader.mark", params: { label: { type: "string", description: "What happened (e.g. 'Lights failed')." } }, description: "Put a marker in Shader's video recording at this moment (scene starts and ends are sent on their own)." },
  desk_names_follow_cast: { command: "settings.deskNames", params: { on: { type: "boolean", description: "true: name each mic's desk channel after who wears it in the live scene; false: leave the names alone (does not put the old ones back: use restore_desk_names)." } }, required: ["on"], description: "Turn on or off naming the desk's mic channels after the cast. The desk's own names are saved before the first rename. Never touches mutes or levels." },
  restore_desk_names: { command: "desk.restoreNames", params: {}, description: "After the show: put the desk's own mic channel names back and stop renaming them after the cast. Returns how many went back." },
  manual_takeover: { command: "manual.set", params: { on: { type: "boolean", description: "true to take manual control (only the operator can turn it off)." } }, required: ["on"], description: "Manual takeover, for when the show goes out of sync: StageMics ignores remote show commands (LiveStage OSC, the API, agents, including you) until the operator turns it off on the StageMics screen. Status shows whether it is on." },
  export_show: { command: "show.export", params: { folder: { type: "string", description: "Folder to save in (default: Documents/StageMics Shows)." } }, description: "Save the whole show (characters with photos, scenes, cast, cues, effect presets, mic → desk input and Dante table) as one .stagemics.json file to open on another computer. Returns its path." },
  save_show_preset: { command: "showpreset.save", params: { name: { type: "string", description: "What to call it (e.g. 'Dress rehearsal mics')." } }, description: "Save the whole show as it is now (casts, mics per scene, cues, levels, characters, effect presets, mic table) as a named preset in the app, to recall it exactly later." },
  list_show_presets: { readOnly: true, command: "showpreset.list", params: {}, description: "Saved show presets, newest first, with their ids." },
  recall_show_preset: { destructive: true, command: "showpreset.recall", params: { id: { type: "string", description: "Preset id from list_show_presets." } }, required: ["id"], description: "Replace the current show with a saved preset (the current show is kept in backups). Refused while a scene is live or recording; never reaches the desk. Confirm with the user first." },
  scene_note: { command: "scene.note", params: { scene, text: { type: "string", description: "The note (empty clears it)." } }, required: ["scene", "text"], description: "Set the crew's note for a scene (shown on the backstage notes page, /backstageNote, and in Build). Notes are also in scenes.list." },
  take_out_of_scene: { destructive: true, command: "scene.leave", params: { scene, character: { type: "string", description: "Character id." } }, required: ["scene", "character"], description: "Take one cast member out of a scene (and its cues). Refused while that scene is live." },
  import_show: { destructive: true, command: "show.import", params: { path: { type: "string", description: "A .stagemics.json show file (or a StageMics show.json) on this computer." }, dryRun: { type: "boolean", description: "Only say what is in it." }, desk: { type: "boolean", description: "Also take the file's desk address (the app stays in dry run)." } }, required: ["path"], description: "Open a show file in place of the current show (kept in backups). Refused while recording or while a scene is live; never reaches the desk. Try dryRun first and confirm with the user." },
  export_recording: { command: "rec.export", params: { session: { type: "string", description: "Recording id (default: the current or last one)." }, scope: { type: "string", description: "show (the whole recording), scenes (each scene separately), or one scene's id / code." }, by: { enum: ["character", "mic"], description: "One file per character (default) or per radio mic." } }, required: ["scope"], description: "Make the video editor's files: one WAV per person covering the whole range, silent where their mic was muted, all starting together. Runs in the background; see recorder_status." },
  test_desk_connection: { readOnly: true, command: "desk.test", params: { host: { type: "string", description: "Desk (MixRack) address; default: the one in Settings → Desk & mics." }, port: { type: "integer", description: "Default: the desk port setting (51325)." } }, description: "Check whether this computer can reach the dLive: opens and closes a TCP connection (no bytes sent, nothing changes on the desk). Says reachable with round-trip ms, or refused / timeout / no route, and lists this computer's addresses with whether one is in the desk's range." },
  greenroom_display: { command: "greenroom.set", params: { layout: { type: "string", enum: ["lower", "lowerAll", "half", "full"], description: "lower: band along the bottom (scene now left, next right; a long cast scrolls); lowerAll: the same band, a bit taller, every name in the scene now and next fitted at once (no scrolling); half: panel down the right side; full: whole screen." }, background: { type: "string", description: "Background colour #RRGGBB (e.g. #008000, the show's key green)." }, showNext: { type: "boolean" }, showNextCast: { type: "boolean", description: "List who is in the next scene." }, showMics: { type: "boolean" }, showPhotos: { type: "boolean" }, showActors: { type: "boolean", description: "Show each actor's name big with their character small under it (a character with no actor keeps its own name)." } }, description: "Change how the green room TV (http://<this computer>:1450/greenroom) looks. Only the fields given change; returns the full settings. Never reaches the desk." },
  micchart_status: { readOnly: true, command: "micchart.status", params: {}, description: "The mic chart (which body pack each character wears per scene, planned on a hosted page): is the Firebase project set, the page's address and the link that opens this show, last push and pull. Never reaches the database." },
  micchart_push: { command: "micchart.push", params: { dryRun: { type: "boolean", description: "Only check: what would go, and whether the chart has changes nobody pulled." }, overwrite: { type: "boolean", description: "Replace changes on the chart that StageMics has not pulled. Only when the user said so." } }, description: "Send this show's scenes, casts, characters and current packs to the mic chart page. Refused while a scene is live or recording. A computer not yet approved files a request and says how to approve it." },
  micchart_pull: { destructive: true, command: "micchart.pull", params: { dryRun: { type: "boolean", description: "Only list what would change (and a sig). Always do this first and show the user." }, sig: { type: "string", description: "The sig from the dry run: applies exactly what it listed, refused if the chart changed since." } }, description: "Take the mic chart's packs (per scene, or none) and actor names into the show. Changes who wears which mic in the show file, never the desk; refused while a scene is live or recording. Dry run first and confirm with the user." },
  network_peers: { readOnly: true, command: "network.peers", params: {}, description: "The show network: every StageMics, LiveStage and StageLight that answers on this network (name, computer, address, version, show, show machine, busy, links), what this StageMics announces, questions from other StageMics waiting on this screen, and show transfers under way." },
  network_test: { readOnly: true, command: "network.test", params: { peer: { type: "string", description: "The app's id, name or address, as network_peers lists it." } }, required: ["peer"], description: "Test the link to one app on the show network, read-only: round-trip ping, plus StageMics' web port or LiveStage's running order. Nothing reaches a desk." },
  shader_start_recording: { live: true, command: "shader.start", params: { inputs: { type: ["string", "array"], items: { type: "string" }, description: "\"default\" (Shader's default cameras) or a list of input ids from shader.inputs." }, name: { type: "string", description: "Take name (default: the show name and date)." } }, description: "Start a recording on Shader's video recorder, when Shader allowed this StageMics to. Shader runs its own pre-flight (signal, disk) and says why it cannot. There is no stop from StageMics. Only when the operator asked." },
  connect_shader: { command: "shader.pair", params: { peer: { type: "string", description: "A Shader from network_peers (id, name or address)." }, address: { type: "string", description: "Or Shader's IP typed by hand." } }, description: "Request connection to Shader's video recorder (scene markers) over the show network. Someone at Shader must answer Allow within 60 s; network_peers → shaderPairing says how it went. Nothing is recorded or changed on Shader by this." },
  send_show_to: { command: "peer.sendShow", params: { peer: { type: "string", description: "The app's id, name or address, as network_peers lists it." } }, required: ["peer"], description: "Offer this whole show (with photos) to another StageMics. Nothing changes there until someone at that computer answers Import; it is refused there while a scene is live or recording. Confirm with the user first." },
  get_show_from: { command: "peer.getShow", params: { peer: { type: "string", description: "The app's id, name or address, as network_peers lists it." } }, required: ["peer"], description: "Ask another StageMics for its show: someone there must say Send, then it waits on this screen for Import (answer_peer)." },
  answer_peer: { destructive: true, command: "peer.answer", params: { id: { type: "string", description: "The question's id (network_peers → asks)." }, accept: { type: "boolean" } }, required: ["id", "accept"], description: "Answer a question from another StageMics: accept an offer to open that show in place of this one (backup kept, refused while live or recording, never touches the desk), or accept a request to send this show there. Only when the user said so." },
  audio_devices: { readOnly: true, command: "audio.devices", params: {}, description: "Audio inputs on this computer (the Dante Virtual Soundcard should be one) with channel counts." },
};

export const MCP_INSTRUCTIONS = [
      "Runs the actors' radio mics on the Allen & Heath dLive through the StageMics app.",
      "Call `status` first. Tools marked [LIVE] change what the audience hears: during a show, only use them when the operator asked. `panic` mutes every mic.",
      "Mic state in `status` is what the desk reports (someone on the desk surface may have changed it).",
      "Saved levels (save_scene_levels) are set when a scene goes live, plus each person's trim: how far the operator moved them from their saved level in the last scene (`status` → levels).",
      "The recorder (recorder_status, start_recording, export_recording) only reads the Dante feed; it never changes what the audience hears.",
      "Scene starts and ends go to Shader's video recorder on their own (video_recorder_status shows whether they arrive).",
    ].join("\n");

/** tools/list */
export function mcpToolList() {
  return Object.entries(SOUND_TOOLS).map(([name, t]) => ({
    name,
    description: `${t.live ? "[LIVE] " : ""}${t.description}`,
    inputSchema: { type: "object" as const, properties: t.params, required: t.required, additionalProperties: false },
    annotations: { readOnlyHint: !!t.readOnly, destructiveHint: !!t.destructive, openWorldHint: !!t.live },
  }));
}

/** tools/call: run the tool's command with `run` and wrap the answer the way MCP wants it. */
export async function mcpCallTool(name: string, args: Json, run: (command: string, args: Json) => unknown) {
  const t = SOUND_TOOLS[name];
  if (!t) return { content: [{ type: "text", text: `Unknown tool ${name}` }], isError: true };
  try {
    const out = await run(t.command, t.map ? t.map(args) : args);
    return { content: [{ type: "text", text: JSON.stringify(out ?? null, null, 1) }] };
  } catch (e) {
    return { content: [{ type: "text", text: e instanceof Error ? e.message : String(e) }], isError: true };
  }
}
