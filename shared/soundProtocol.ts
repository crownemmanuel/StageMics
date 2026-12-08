// How LiveStage (or anything else on the network) drives the Sound app, which owns the dLive.
// OSC over UDP to the Sound app's OSC port. Every argument is an OSC string or int32; commands set a
// state ("Joseph muted"), never toggle, so sending one twice is harmless (UDP can drop a packet).
//
// `who` names a mic: its number ("3"), the character's id, or the character's name (case-insensitive).
// Scene ids are LiveStage scene ids (scene_…), so scenes imported from a LiveStage show match up.
//
// No imports and only erasable TypeScript: Node loads this file directly (type stripping).

/** The Sound app's web server: operator screen at /, backstage mic check at /backstage. */
export const SOUND_HTTP_PORT = 1450;
/** The Sound app listens for OSC commands here. */
export const SOUND_OSC_PORT = 1451;

/** 2: the catalog (/sound/catalog), its revision in /sound/hello, and cue ids in /sound/cue/go. A v1 sender still works. */
export const SOUND_PROTOCOL_VERSION = 2;

export const SOUND_OSC = {
  /** s:sceneId: show this scene on the operator screen without changing any mic. */
  sceneSelect: "/sound/scene/select",
  /** s:sceneId: select the scene and apply its first cue. */
  sceneActivate: "/sound/scene/activate",
  /** Mute every mic of the active scene and leave it. */
  sceneEnd: "/sound/scene/end",
  /** s:sceneId i:cue (1-based) or s:cueId (from the catalog; stays right when cues are added or moved): apply exactly that cue. */
  cueGo: "/sound/cue/go",
  /** Apply the active scene's next cue. */
  cueNext: "/sound/cue/next",
  /** s:who i:live (1 = live, 0 = muted). */
  mic: "/sound/mic",
  /** s:who s:preset ("none" clears) [s:amount light | medium | full]. */
  fx: "/sound/fx",
  /** Re-apply the active cue: what LiveStage sends when a track that moved mics stops or jumps. */
  restore: "/sound/restore",
  /** Mute every mic. */
  panic: "/sound/panic",
  /** i:version: ask the Sound app to answer with /sound/hello to the sender's address and port. */
  ping: "/sound/ping",
  /** [i:replyPort]: ask for the catalog (scenes and cues). It goes to the sender's address, at replyPort when given. */
  catalog: "/sound/catalog",
} as const;

/** What the Sound app sends back to whoever pinged it last (address and port of that ping). */
export const SOUND_OSC_REPLY = {
  /** i:protocolVersion s:appVersion i:deskConnected (0/1) i:catalogRevision (v2: changes whenever a scene or cue does; ask for the catalog again) i:manualTakeover (v2: 1 while StageMics ignores remote show commands). */
  hello: "/sound/hello",
  /** i:mic s:name i:live — whenever a mic changes, from any source (cue, operator, the desk itself). */
  mic: "/sound/state/mic",
  /** s:sceneId i:cue (1-based, 0 = none active). */
  cue: "/sound/state/cue",
  /** The catalog, one small message per item, in this order. i:revision i:scenes i:cues */
  catalogBegin: "/sound/catalog/begin",
  /** s:sceneId s:code s:name i:cues (running order) */
  catalogScene: "/sound/catalog/scene",
  /** s:sceneId s:liveStageSceneId: a LiveStage scene that means this StageMics scene (top-level import). */
  catalogAlias: "/sound/catalog/alias",
  /** s:sceneId i:cue (1-based) s:cueId s:label */
  catalogCue: "/sound/catalog/cue",
  /** i:revision: the catalog is complete when the counts in begin were all received. */
  catalogEnd: "/sound/catalog/end",
} as const;

export type SoundFxAmount = "light" | "medium" | "full";
