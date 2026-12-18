import { isLang } from "./i18n";
import type { OwnerTurn } from "./agent";
import type { ImageBlock } from "./model";

// Reads one owner turn from a request body. Shared by /api/agent (whole reply as JSON) and
// /api/agent/stream (the voice agent's streamed reply), so both accept exactly the same input.
// Body: { token?, type: "message", text, image?, language? } or { token, type: "confirm" | "cancel", language? }
export function parseOwnerTurn(body: Record<string, unknown>): { token: string | null; turn: OwnerTurn } | { error: string } {
  const token = typeof body.token === "string" && /^[0-9a-f-]{36}$/.test(body.token) ? body.token : null;
  let turn: OwnerTurn;
  if (body.type === "confirm" || body.type === "cancel") {
    if (!token) return { error: "invalid" };
    turn = { type: body.type };
  } else if (body.image != null || (typeof body.text === "string" && body.text.trim())) {
    const image = readImage(body.image);
    if (body.image != null && !image) return { error: "That photo could not be read. Please use a JPEG or PNG photo." };
    turn = { type: "message", text: typeof body.text === "string" ? body.text : "", ...(image ? { image } : {}) };
  } else {
    return { error: "invalid" };
  }
  if (isLang(body.language)) turn.screenLanguage = body.language;
  return { token, turn };
}

const IMAGE_TYPES = ["image/jpeg", "image/png", "image/webp", "image/gif"] as const;
const MAX_IMAGE_BASE64 = 6_000_000; // about 4.5 MB; the page shrinks photos well below this

// Checks a photo sent as { media_type, data } with base64 data.
function readImage(value: unknown): ImageBlock["source"] | null {
  if (typeof value !== "object" || value === null) return null;
  const v = value as Record<string, unknown>;
  const type = IMAGE_TYPES.find((t) => t === v.media_type);
  if (!type || typeof v.data !== "string" || v.data.length === 0 || v.data.length > MAX_IMAGE_BASE64) return null;
  if (!/^[A-Za-z0-9+/]+=*$/.test(v.data)) return null;
  return { type: "base64", media_type: type, data: v.data };
}
