import { handleOwnerTurn } from "@/lib/agent";
import { parseOwnerTurn } from "@/lib/agentRequest";
import { callClaude } from "@/lib/model";

// POST /api/agent
// Body: { token?, type: "message", text, image?, language? } or { token, type: "confirm" | "cancel", language? }
// The token comes back in every reply; the dashboard sends it with the next turn to continue the conversation.
// The voice agent uses /api/agent/stream instead, which runs the same turn but streams the reply.
//
// TODO(before launch): this route has no sign-in yet. Anyone holding a token can act on that kitchen.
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

  try {
    return Response.json(await handleOwnerTurn(parsed.token, parsed.turn, callClaude));
  } catch (error) {
    console.error("Agent turn failed", error);
    return Response.json({ error: "The assistant is not reachable right now. Please try again." }, { status: 502 });
  }
}
