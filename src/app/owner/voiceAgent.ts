// The voice agent: a hands-free spoken conversation with the kitchen assistant.
//
// The dictation mic (voice.ts + OwnerChat) is push-to-talk: she taps, speaks, taps again, checks the text
// and taps Send. The voice agent is a real-time loop instead, built as a streaming pipeline:
//
//   microphone ──► speech-to-text ──► end-of-turn detection ──► Claude agent (tools) ──► streamed reply
//        ▲                                                                                  │
//        └──── barge-in: if she starts talking, the voice stops ◄── sentence-by-sentence text-to-speech
//
// - Always listening: recognition sessions restart by themselves, so she never taps to speak.
// - End of turn: when she has been quiet for END_OF_TURN_MS after speaking, her words are sent.
// - Streaming: the server streams Claude's reply (/api/agent/stream); each finished sentence is spoken
//   at once, so she hears the start of the answer while the rest is still being written.
// - Barge-in: if she speaks while the assistant is talking, the voice stops and her new words become the
//   next turn. Words that match what the assistant itself just said are ignored (the mic hearing the speaker).
// - Spoken Yes/No: when an action is waiting for her confirmation, a short "haan", "yes", "ಹೌದು" (exact
//   phrases only, listed below; no model involved) confirms it, and "nahin", "no", "ಬೇಡ" cancels it.
//
// Speech-to-text and text-to-speech use the browser's built-in engines (free, no extra service). They are
// isolated in voice.ts, so a streaming speech service can replace them later without touching this loop.

import type { AgentReply, AgentStep } from "@/lib/agent";
import type { OwnerLang } from "./voice";
import { newRecognition, utteranceFor, type Recognition } from "./voice";

const END_OF_TURN_MS = 1100; // silence after her last words that counts as "I'm done"
const MIN_BARGE_IN_WORDS = 2; // a cough or a single misheard word should not cut the assistant off

export type VoiceState = "off" | "listening" | "thinking" | "speaking";
export type TurnKind = "message" | "confirm" | "cancel";

export type VoiceAgentHooks = {
  lang: () => OwnerLang;
  token: () => string | null;
  hasPending: () => boolean; // an action is waiting for her Yes or No
  onState: (state: VoiceState) => void;
  onPartial: (text: string) => void; // what she is saying right now, shown live
  onOwnerTurn: (text: string, kind: TurnKind) => void; // her finished turn, to show in the chat
  onAgentText: (soFar: string) => void; // the reply so far, while it streams
  onStep: (step: AgentStep) => void;
  onDone: (reply: AgentReply) => void;
  onError: (reason: "no-permission" | "network" | "no-mic" | "server", message?: string) => void;
};

export class VoiceAgent {
  private state: VoiceState = "off";
  private recognition: Recognition | null = null;
  private heard = ""; // finished words of the turn she is speaking now
  private sessionFinal = ""; // finished words from the recognition session that is running
  private interim = "";
  private dropSession = false; // the running session's words were already sent; don't add them again
  private muted = false; // she interrupted this reply: don't speak the rest of it
  private endTimer: ReturnType<typeof setTimeout> | null = null;
  private inFlight = false; // a turn is running on the server
  private queuedTurn: string | null = null; // words she said while the server was still working
  private speaker: SentenceSpeaker;

  constructor(private hooks: VoiceAgentHooks) {
    this.speaker = new SentenceSpeaker(hooks.lang, () => this.afterSpeaking());
    this.speaker.agent = this;
  }

  get current() {
    return this.state;
  }

  start() {
    if (this.state !== "off") return;
    if (!newRecognition(this.hooks.lang())) {
      this.hooks.onError("no-mic");
      return;
    }
    this.setState("listening");
    this.listen();
  }

  stop() {
    this.setState("off");
    this.clearEndTimer();
    this.recognition?.abort();
    this.recognition = null;
    this.speaker.stop();
    this.heard = "";
    this.sessionFinal = "";
    this.interim = "";
    this.queuedTurn = null;
    this.hooks.onPartial("");
  }

  // Tap on the status button while it talks: stop the voice and listen.
  interrupt() {
    if (this.state !== "speaking") return;
    this.muted = true;
    this.speaker.stop();
    this.setState(this.inFlight ? "thinking" : "listening");
  }

  // A Yes/No button tap while the voice agent is on goes through the same streamed turn.
  submit(kind: TurnKind, shown: string, text = "") {
    if (this.state === "off" || this.inFlight) return;
    this.speaker.stop();
    this.hooks.onOwnerTurn(shown, kind);
    void this.runTurn(kind, text);
  }

  // ---- listening ---------------------------------------------------------------------------------

  private listen() {
    if (this.state === "off") return;
    const r = newRecognition(this.hooks.lang());
    if (!r) return;
    this.recognition = r;
    this.sessionFinal = "";
    r.onresult = (event) => {
      let finals = "";
      let partial = "";
      for (let i = 0; i < event.results.length; i++) {
        const result = event.results[i];
        if (result.isFinal) finals += result[0].transcript;
        else partial += result[0].transcript;
      }
      this.sessionFinal = finals.trim();
      this.interim = partial.trim();
      this.onSpeech([this.heard, this.sessionFinal, this.interim].filter(Boolean).join(" "));
    };
    r.onerror = (event) => {
      if (event.error === "no-speech" || event.error === "aborted") return; // normal: the session just ends
      if (event.error === "not-allowed" || event.error === "service-not-allowed") {
        this.hooks.onError("no-permission");
        this.stop();
      } else if (event.error === "network") {
        this.hooks.onError("network");
        this.stop();
      }
    };
    r.onend = () => {
      if (!this.dropSession && this.sessionFinal && !this.isEcho(this.sessionFinal)) {
        this.heard = [this.heard, this.sessionFinal].filter(Boolean).join(" ");
      }
      this.dropSession = false;
      this.sessionFinal = "";
      this.interim = "";
      if (this.state !== "off") this.listen(); // keep listening: she never taps to speak
    };
    try {
      r.start();
    } catch {
      // start() throws if a session is still closing; try again shortly
      setTimeout(() => this.listen(), 300);
    }
  }

  // Called on every recognition result, with everything heard so far in this turn.
  private onSpeech(text: string) {
    const words = text.trim();
    if (!words || this.isEcho(words)) return;
    if (this.state === "speaking" && wordCount(words) >= MIN_BARGE_IN_WORDS) {
      // Barge-in: she is talking over the assistant. Stop the voice and treat this as her next turn.
      this.muted = true;
      this.speaker.stop();
      this.setState(this.inFlight ? "thinking" : "listening");
    }
    if (this.state === "speaking") return; // too short to count yet
    this.hooks.onPartial(words);
    this.clearEndTimer();
    this.endTimer = setTimeout(() => this.endOfTurn(), END_OF_TURN_MS);
  }

  private endOfTurn() {
    this.endTimer = null;
    const text = [this.heard, this.sessionFinal, this.interim].filter(Boolean).join(" ").replace(/\s+/g, " ").trim();
    this.heard = "";
    this.sessionFinal = "";
    this.interim = "";
    // The running session's words are in this turn now; end it so they aren't added to the next one.
    this.dropSession = true;
    this.recognition?.abort();
    this.hooks.onPartial("");
    if (!text || this.state === "off") return;
    if (this.inFlight) {
      this.queuedTurn = [this.queuedTurn, text].filter(Boolean).join(" "); // sent when the current turn ends
      return;
    }
    this.commit(text);
  }

  private commit(text: string) {
    const kind: TurnKind = this.hooks.hasPending() ? yesOrNo(text) ?? "message" : "message";
    this.hooks.onOwnerTurn(text, kind);
    void this.runTurn(kind, text);
  }

  // ---- one turn on the server --------------------------------------------------------------------

  private async runTurn(kind: TurnKind, text: string) {
    this.inFlight = true;
    this.setState("thinking");
    this.muted = false;
    this.speaker.reset();
    let reply = "";
    try {
      const response = await fetch("/api/agent/stream", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          type: kind,
          ...(kind === "message" ? { text } : {}),
          token: this.hooks.token(),
          language: this.hooks.lang(),
        }),
      });
      if (!response.ok || !response.body) {
        const result = await response.json().catch(() => ({}));
        throw new Error(result.error ?? "Something went wrong.");
      }
      // Newline-delimited JSON: one event per line, read as it arrives.
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let newline: number;
        while ((newline = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, newline).trim();
          buffer = buffer.slice(newline + 1);
          if (!line) continue;
          const event = JSON.parse(line);
          if (event.type === "text") {
            reply += event.delta;
            this.hooks.onAgentText(reply);
            if (this.queuedTurn == null && !this.muted && this.state !== "off") this.speaker.push(event.delta);
          } else if (event.type === "step") {
            this.hooks.onStep(event.step);
          } else if (event.type === "error") {
            throw new Error(event.error);
          } else if (event.type === "done") {
            const { type: _type, ...result } = event;
            void _type;
            // A fallback reply ("Sorry, I could not finish that") is not streamed, so speak it here.
            if (!reply && result.reply && this.queuedTurn == null && !this.muted) this.speaker.push(result.reply);
            this.hooks.onDone(result as AgentReply);
          }
        }
      }
    } catch (error) {
      this.hooks.onError("server", error instanceof Error ? error.message : undefined);
    } finally {
      this.inFlight = false;
    }
    if (this.state === "off") return;
    if (this.queuedTurn != null) {
      // She spoke again while this turn was running: that wins over the rest of this reply.
      const next = this.queuedTurn;
      this.queuedTurn = null;
      this.speaker.stop();
      this.commit(next);
      return;
    }
    this.speaker.finish(); // speak any last words without a full stop; afterSpeaking() runs when the voice is done
  }

  private afterSpeaking() {
    if (this.state === "speaking" || (this.state === "thinking" && !this.inFlight)) this.setState("listening");
  }

  // ---- helpers -----------------------------------------------------------------------------------

  private setState(state: VoiceState) {
    if (state === "speaking" && this.state === "off") return;
    this.state = state;
    this.hooks.onState(state);
  }

  private clearEndTimer() {
    if (this.endTimer) clearTimeout(this.endTimer);
    this.endTimer = null;
  }

  // The microphone also hears the phone's speaker. Words that are mostly what the assistant just said
  // are its own voice, not hers. (Earphones avoid this entirely.)
  private isEcho(text: string): boolean {
    const spoken = this.speaker.recentWords();
    if (spoken.size === 0) return false;
    const words = normalise(text).split(" ").filter(Boolean);
    if (words.length === 0) return false;
    const overlap = words.filter((w) => spoken.has(w)).length / words.length;
    return overlap >= 0.6;
  }

  // Called by the speaker when the first sentence starts playing.
  markSpeaking() {
    if (this.state === "thinking" || this.state === "listening") this.setState("speaking");
  }
}

// ---- streamed text-to-speech ---------------------------------------------------------------------

// Speaks a reply as it streams in: text is cut at the end of each sentence and queued, so the first
// sentence plays while Claude is still writing the next. Short utterances also avoid Chrome's habit of
// stopping long ones after about 15 seconds.
export class SentenceSpeaker {
  private buffer = "";
  private queue: string[] = [];
  private playing = false;
  private finished = false;
  private generation = 0; // bumped on stop(), so callbacks from cancelled speech are ignored
  private spoken: string[] = [];
  private spokenAt = 0;
  agent: VoiceAgent | null = null;

  constructor(
    private lang: () => OwnerLang,
    private onIdle: () => void,
  ) {}

  reset() {
    this.stop();
    this.finished = false;
  }

  push(delta: string) {
    this.buffer += delta;
    // A sentence ends at . ! ? or the Devanagari danda once a space or new line follows it, so "3.5" or a
    // full stop at the very end of what has arrived so far waits for the next piece; finish() flushes the rest.
    const pattern = /^[\s\S]*?[.!?।॥](?=\s)|^[^\n]*\n/;
    let match: RegExpMatchArray | null;
    while ((match = this.buffer.match(pattern))) {
      this.buffer = this.buffer.slice(match[0].length);
      const sentence = match[0].trim();
      if (sentence) this.enqueue(sentence);
    }
  }

  finish() {
    if (this.buffer.trim()) this.enqueue(this.buffer.trim());
    this.buffer = "";
    this.finished = true;
    if (!this.playing && this.queue.length === 0) this.onIdle();
  }

  stop() {
    this.generation++;
    this.buffer = "";
    this.queue = [];
    this.playing = false;
    if (typeof window !== "undefined" && "speechSynthesis" in window) window.speechSynthesis.cancel();
  }

  // Words spoken in the last few seconds, for echo filtering.
  recentWords(): Set<string> {
    if (Date.now() - this.spokenAt > 4000 && !this.playing) return new Set();
    return new Set(normalise(this.spoken.join(" ")).split(" ").filter(Boolean));
  }

  private enqueue(sentence: string) {
    this.queue.push(sentence);
    if (!this.playing) void this.playNext();
  }

  private async playNext() {
    const sentence = this.queue.shift();
    if (sentence == null) {
      this.playing = false;
      if (this.finished) this.onIdle();
      return;
    }
    this.playing = true;
    const generation = this.generation;
    const utterance = await utteranceFor(sentence, this.lang());
    if (generation !== this.generation) return; // stopped while preparing
    if (!utterance) {
      void this.playNext(); // no voice for this language: the text is still on screen
      return;
    }
    this.spoken = [...this.spoken.slice(-3), sentence];
    this.spokenAt = Date.now();
    utterance.onstart = () => {
      if (generation === this.generation) this.agent?.markSpeaking();
    };
    const next = () => {
      if (generation !== this.generation) return;
      this.spokenAt = Date.now();
      void this.playNext();
    };
    utterance.onend = next;
    utterance.onerror = next;
    window.speechSynthesis.speak(utterance);
  }
}

// ---- spoken Yes / No -----------------------------------------------------------------------------

// Exact short answers only. Anything longer goes to Claude as an ordinary message, which (as with typing)
// drops the waiting action instead of guessing. English words are accepted in every language, since
// people mix them in.
const YES = [
  "yes", "yeah", "yep", "ok", "okay", "sure", "confirm", "go ahead", "do it", "yes please", "haan", "han", "ha", "ji",
  "हाँ", "हां", "जी", "जी हाँ", "हाँ जी", "ठीक है", "कर दो", "हो", "होय", "ठीक आहे",
  "ಹೌದು", "ಹೂಂ", "ಸರಿ", "ಮಾಡಿ", "ஆமா", "ஆமாம்", "சரி", "అవును", "సరే", "అതെ", "ശരി",
  "হ্যাঁ", "হ্যা", "ঠিক আছে", "હા", "હાં", "બરાબર",
];
const NO = [
  "no", "nope", "cancel", "dont", "don't", "stop", "no thanks", "nahi", "nahin", "na",
  "नहीं", "नही", "ना", "मत करो", "रहने दो", "नाही", "नको",
  "ಇಲ್ಲ", "ಬೇಡ", "இல்ல", "இல்லை", "வேண்டாம்", "కాదు", "వద్దు", "లేదు", "ഇല്ല", "വേണ്ട",
  "না", "ના", "નહીં", "રહેવા દો",
];
const YES_SET = new Set(YES.map(normalise));
const NO_SET = new Set(NO.map(normalise));

export function yesOrNo(text: string): "confirm" | "cancel" | null {
  const t = normalise(text);
  if (YES_SET.has(t)) return "confirm";
  if (NO_SET.has(t)) return "cancel";
  return null;
}

function normalise(text: string): string {
  return text
    .toLowerCase()
    .replace(/[.,!?।॥'"’]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function wordCount(text: string): number {
  return text.trim().split(/\s+/).filter(Boolean).length;
}
