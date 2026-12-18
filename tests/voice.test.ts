// Checks the voice agent's pieces that don't need a microphone or a browser:
//   1. the agent streams Claude's words and steps as events, in order, and the turn ends the same as before;
//   2. replies are cut into sentences correctly while they stream, so speech can start early;
//   3. spoken Yes/No is recognised only from exact short answers.
// Run with: npm run test:voice   (needs DATABASE_URL in .env, like test:agent)
import assert from "node:assert/strict";

delete process.env.GODADDY_API_KEY;
delete process.env.GODADDY_API_SECRET;

import { handleOwnerTurn, type AgentEvent } from "../src/lib/agent";
import { db } from "../src/lib/db";
import type { ModelCall, ModelResponse } from "../src/lib/model";
import { SentenceSpeaker, yesOrNo } from "../src/app/owner/voiceAgent";

let passed = 0;
async function check(name: string, run: () => Promise<void> | void) {
  await run();
  passed++;
  console.log(`  ✓ ${name}`);
}

// A stand-in for Claude that streams its text in small pieces through onText, as the real stream does.
function streamingModel(replies: ModelResponse[]): ModelCall {
  return async (req) => {
    const reply = replies.shift() ?? { content: [{ type: "text", text: "Done." }] };
    for (const block of reply.content) {
      if (block.type === "text" && req.onText) for (const piece of block.text.match(/[\s\S]{1,7}/g) ?? []) req.onText(piece);
    }
    return reply;
  };
}

// The browser's speech engine, faked: utterances "play" instantly and are recorded.
const played: string[] = [];
class FakeUtterance {
  voice = null;
  lang = "";
  rate = 1;
  onstart: (() => void) | null = null;
  onend: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(public text: string) {}
}
Object.assign(globalThis, {
  window: {
    speechSynthesis: {
      getVoices: () => [{ lang: "en-IN" }, { lang: "hi-IN" }], // a phone with Indian English and Hindi voices
      cancel: () => {},
      addEventListener: () => {},
      speak: (u: FakeUtterance) => {
        played.push(u.text);
        u.onstart?.();
        setTimeout(() => u.onend?.(), 0);
      },
    },
  },
  SpeechSynthesisUtterance: FakeUtterance,
});
const tick = () => new Promise((r) => setTimeout(r, 20));

async function main() {
  console.log("Voice agent");
  let token: string | null = null;

  await check("streamed turn: text pieces arrive in order, then the same reply as the JSON route", async () => {
    const events: AgentEvent[] = [];
    const model = streamingModel([
      { content: [{ type: "tool_use", id: "d1", name: "check_domain", input: { domain: "lakshmitiffins.in" } }] },
      { content: [{ type: "text", text: "Good news, lakshmitiffins.in is free. Shall I take it?" }] },
    ]);
    const reply = await handleOwnerTurn(null, { type: "message", text: "Is lakshmitiffins.in free?" }, model, (e) => events.push(e));
    token = reply.token;
    const text = events.filter((e) => e.type === "text").map((e) => (e as { delta: string }).delta).join("");
    assert.equal(text, reply.reply, "the streamed words add up to the final reply");
    assert.ok(events.length > 3, "the reply came in several pieces");
    const stepAt = events.findIndex((e) => e.type === "step");
    const firstText = events.findIndex((e) => e.type === "text");
    assert.ok(stepAt >= 0 && stepAt < firstText, "the domain check step is sent before the words that follow it");
  });

  await check("without onEvent, the turn works exactly as before (nothing streamed)", async () => {
    let streamed = false;
    const model: ModelCall = async (req) => {
      if (req.onText) streamed = true;
      return { content: [{ type: "text", text: "Okay." }] };
    };
    const reply = await handleOwnerTurn(token, { type: "message", text: "thanks" }, model);
    assert.equal(reply.reply, "Okay.");
    assert.equal(streamed, false);
  });

  await check("speaker cuts a streaming reply into sentences and speaks each as soon as it is complete", async () => {
    played.length = 0;
    let idle = false;
    const speaker = new SentenceSpeaker(() => "en", () => (idle = true));
    speaker.reset();
    for (const piece of ["Your menu is sa", "ved. Ragi mudde is eig", "hty rupees. It costs 3.", "5 kilos of rice? No", " problem"]) {
      speaker.push(piece);
      await tick();
    }
    assert.deepEqual(
      played,
      ["Your menu is saved.", "Ragi mudde is eighty rupees.", "It costs 3.5 kilos of rice?"],
      "sentences play while the rest is still arriving, and a decimal point does not end a sentence",
    );
    speaker.finish();
    await tick();
    assert.deepEqual(played.slice(3), ["No problem"], "finish() speaks the last words, which have no full stop");
    assert.equal(idle, true);
  });

  await check("speaker handles Hindi danda and stops instantly on barge-in", async () => {
    played.length = 0;
    const speaker = new SentenceSpeaker(() => "hi", () => {});
    speaker.reset();
    speaker.push("आपका मेनू सेव हो गया। अब ");
    await tick();
    assert.deepEqual(played, ["आपका मेनू सेव हो गया।"]);
    speaker.stop();
    speaker.push("यह नहीं बोलना चाहिए। ");
    speaker.stop();
    await tick();
    assert.equal(played.length, 1, "nothing queued before stop() is spoken after it");
  });

  await check("spoken Yes/No: exact short answers only, in several languages", () => {
    for (const yes of ["Yes", "haan", "हाँ", "ಹೌದು", "சரி", "ok."]) assert.equal(yesOrNo(yes), "confirm", yes);
    for (const no of ["No", "nahin", "नहीं", "ಬೇಡ", "வேண்டாம்", "না"]) assert.equal(yesOrNo(no), "cancel", no);
    for (const other of ["yes but make it ninety rupees", "no wait change the price", "हाँ पर कल से", "maybe"]) {
      assert.equal(yesOrNo(other), null, `"${other}" goes to Claude as a message`);
    }
  });

  if (token) await db().query("DELETE FROM conversations WHERE token = ?", [token]);
  await db().end();
  console.log(`\nAll ${passed} checks passed.`);
}

main().catch(async (error) => {
  console.error(error);
  await db().end().catch(() => {});
  process.exit(1);
});
