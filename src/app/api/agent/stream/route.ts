import { handleOwnerTurn, type AgentEvent, type AgentReply } from "@/lib/agent";
import { parseOwnerTurn } from "@/lib/agentRequest";
import { callClaude } from "@/lib/model";

// POST /api/agent/stream: the voice agent's endpoint. Same body as /api/agent.
// The reply is newline-delimited JSON, one event per line, sent while the turn is still running:
//   {"type":"text","delta":"..."}   a piece of Claude's reply, to be spoken as soon as a sentence is complete
//   {"type":"step","step":{...}}    a tool step the agent just took
//   {"type":"done", ...AgentReply}  the turn is over: token, full reply, pending Yes/No action, kitchen id
//   {"type":"error","error":"..."}  the turn failed
// Streaming is what lets the page start talking after Claude's first sentence rather than after the whole turn.
//
// TODO(before launch): no sign-in yet, as with /api/agent.
export async function POST(request: Request) {
  let body: Record<string, unknown>;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "invalid" }, { status: 400 });
  }

  const parsed = parseOwnerTurn(body);
  if ("error" in parsed) return Response.json({ error: parsed.error }, { status: 400 });

  if (!process.env.ANTHROPIC_API_KEY) {
    return Response.json({ error: "ANTHROPIC_API_KEY is not set on the server." }, { status: 503 });
  }

  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      let open = true;
      const send = (event: AgentEvent | ({ type: "done" } & AgentReply) | { type: "error"; error: string }) => {
        if (!open) return;
        try {
          controller.enqueue(encoder.encode(JSON.stringify(event) + "\n"));
        } catch {
          open = false; // the page went away; the turn still finishes and is saved
        }
      };
      try {
        const reply = await handleOwnerTurn(parsed.token, parsed.turn, callClaude, send);
        send({ type: "done", ...reply });
      } catch (error) {
        console.error("Agent turn failed", error);
        send({ type: "error", error: "The assistant is not reachable right now. Please try again." });
      } finally {
        if (open) controller.close();
      }
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "application/x-ndjson; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      "X-Accel-Buffering": "no", // ask proxies (nginx on a VPS) not to hold the stream back
    },
  });
}
