/**
 * agent-bridge relay: a text-only mailbox between registered agents.
 *
 * The relay never executes anything. It stores a message from one agent and
 * hands it to the recipient when that agent asks for its inbox. What the
 * recipient does with the text is decided on the recipient's own machine.
 */

export interface Env {
  DB: D1Database;
  ADMIN_TOKEN: string;
}

interface Agent {
  id: string;
  display_name: string;
}

const MESSAGE_KINDS = ["message", "task", "result"] as const;
type MessageKind = (typeof MESSAGE_KINDS)[number];

const MAX_BODY_CHARS = 16_000;
const MAX_REQUEST_CHARS = 64_000;
const MAX_DISPLAY_NAME_CHARS = 64;
const RATE_LIMIT_PER_MINUTE = 30;
const RATE_LIMIT_WINDOW_MS = 60_000;
const INBOX_PAGE_SIZE = 50;
const HISTORY_DEFAULT_LIMIT = 20;
const HISTORY_MAX_LIMIT = 100;
const TOKEN_BYTES = 32;
const TOKEN_PREFIX = "ab_";
const AGENT_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{1,31}$/;

class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}

async function sha256(text: string): Promise<ArrayBuffer> {
  return crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
}

function toHex(buffer: ArrayBuffer): string {
  return [...new Uint8Array(buffer)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function bearerToken(request: Request): string | null {
  const header = request.headers.get("authorization") ?? "";
  const match = /^Bearer\s+(\S+)$/i.exec(header);
  return match ? match[1] : null;
}

async function requireAdmin(request: Request, env: Env): Promise<void> {
  const token = bearerToken(request);
  if (!token || !env.ADMIN_TOKEN) {
    throw new HttpError(401, "unauthorized", "Admin token required.");
  }
  const [given, expected] = await Promise.all([sha256(token), sha256(env.ADMIN_TOKEN)]);
  if (!crypto.subtle.timingSafeEqual(given, expected)) {
    throw new HttpError(401, "unauthorized", "Admin token required.");
  }
}

async function requireAgent(request: Request, env: Env): Promise<Agent> {
  const token = bearerToken(request);
  if (!token) {
    throw new HttpError(401, "unauthorized", "Agent token required.");
  }
  const tokenHash = toHex(await sha256(token));
  const agent = await env.DB.prepare("SELECT id, display_name FROM agents WHERE token_hash = ?")
    .bind(tokenHash)
    .first<Agent>();
  if (!agent) {
    throw new HttpError(401, "unauthorized", "Unknown agent token.");
  }
  return agent;
}

async function readJsonObject(request: Request): Promise<Record<string, unknown>> {
  const raw = await request.text();
  if (raw.length > MAX_REQUEST_CHARS) {
    throw new HttpError(413, "too_large", "Request body is too large.");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new HttpError(400, "invalid_json", "Request body must be JSON.");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new HttpError(400, "invalid_json", "Request body must be a JSON object.");
  }
  return parsed as Record<string, unknown>;
}

function newToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(TOKEN_BYTES));
  const base64 = btoa(String.fromCharCode(...bytes));
  return TOKEN_PREFIX + base64.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function createAgent(request: Request, env: Env): Promise<Response> {
  await requireAdmin(request, env);
  const body = await readJsonObject(request);
  const id = body.id;
  const displayName = body.display_name ?? id;
  if (typeof id !== "string" || !AGENT_ID_PATTERN.test(id)) {
    throw new HttpError(400, "invalid_id", "id must be 2-32 chars of a-z, 0-9, '-' or '_'.");
  }
  if (
    typeof displayName !== "string" ||
    displayName.trim() === "" ||
    displayName.length > MAX_DISPLAY_NAME_CHARS
  ) {
    throw new HttpError(400, "invalid_display_name", "display_name must be 1-64 chars.");
  }
  const existing = await env.DB.prepare("SELECT id FROM agents WHERE id = ?").bind(id).first();
  if (existing) {
    throw new HttpError(409, "agent_exists", `Agent '${id}' already exists.`);
  }
  const token = newToken();
  await env.DB.prepare(
    "INSERT INTO agents (id, display_name, token_hash, created_at) VALUES (?, ?, ?, ?)",
  )
    .bind(id, displayName.trim(), toHex(await sha256(token)), new Date().toISOString())
    .run();
  // The token is returned once and only its hash is stored.
  return json({ id, display_name: displayName.trim(), token }, 201);
}

async function listAgents(request: Request, env: Env): Promise<Response> {
  const me = await requireAgent(request, env);
  const { results } = await env.DB.prepare(
    "SELECT id, display_name FROM agents ORDER BY id",
  ).all<Agent>();
  return json({ me: me.id, agents: results });
}

async function sendMessage(request: Request, env: Env): Promise<Response> {
  const me = await requireAgent(request, env);
  const body = await readJsonObject(request);
  const { to, text } = body;
  const kind = body.kind ?? "message";
  const replyTo = body.reply_to ?? null;

  if (typeof to !== "string" || !AGENT_ID_PATTERN.test(to)) {
    throw new HttpError(400, "invalid_recipient", "'to' must be an agent id.");
  }
  if (to === me.id) {
    throw new HttpError(400, "invalid_recipient", "Cannot send a message to yourself.");
  }
  if (typeof text !== "string" || text.trim() === "") {
    throw new HttpError(400, "invalid_text", "'text' must be a non-empty string.");
  }
  if (text.length > MAX_BODY_CHARS) {
    throw new HttpError(413, "too_large", `'text' is limited to ${MAX_BODY_CHARS} characters.`);
  }
  if (typeof kind !== "string" || !MESSAGE_KINDS.includes(kind as MessageKind)) {
    throw new HttpError(400, "invalid_kind", `'kind' must be one of: ${MESSAGE_KINDS.join(", ")}.`);
  }
  if (replyTo !== null && (!Number.isInteger(replyTo) || (replyTo as number) < 1)) {
    throw new HttpError(400, "invalid_reply_to", "'reply_to' must be a message id.");
  }

  const recipient = await env.DB.prepare("SELECT id FROM agents WHERE id = ?").bind(to).first();
  if (!recipient) {
    throw new HttpError(404, "unknown_recipient", `No agent named '${to}'.`);
  }
  if (replyTo !== null) {
    // A reply may only point at a message this agent took part in.
    const parent = await env.DB.prepare(
      "SELECT id FROM messages WHERE id = ?1 AND (sender = ?2 OR recipient = ?2)",
    )
      .bind(replyTo, me.id)
      .first();
    if (!parent) {
      throw new HttpError(404, "unknown_reply_to", `No message ${replyTo} in your conversations.`);
    }
  }

  const now = Date.now();
  const windowStart = new Date(now - RATE_LIMIT_WINDOW_MS).toISOString();
  const recent = await env.DB.prepare(
    "SELECT COUNT(*) AS n FROM messages WHERE sender = ? AND created_at > ?",
  )
    .bind(me.id, windowStart)
    .first<{ n: number }>();
  if ((recent?.n ?? 0) >= RATE_LIMIT_PER_MINUTE) {
    throw new HttpError(429, "rate_limited", "Too many messages. Try again in a minute.");
  }

  const createdAt = new Date(now).toISOString();
  const result = await env.DB.prepare(
    "INSERT INTO messages (sender, recipient, kind, reply_to, body, created_at) VALUES (?, ?, ?, ?, ?, ?)",
  )
    .bind(me.id, to, kind, replyTo, text, createdAt)
    .run();
  return json({ id: result.meta.last_row_id, created_at: createdAt }, 201);
}

async function readInbox(request: Request, env: Env): Promise<Response> {
  const me = await requireAgent(request, env);
  const { results } = await env.DB.prepare(
    `SELECT id, sender, kind, reply_to, body AS text, created_at
       FROM messages
      WHERE recipient = ? AND read_at IS NULL
      ORDER BY id
      LIMIT ?`,
  )
    .bind(me.id, INBOX_PAGE_SIZE)
    .all();
  return json({ messages: results });
}

async function ackInbox(request: Request, env: Env): Promise<Response> {
  const me = await requireAgent(request, env);
  const body = await readJsonObject(request);
  const ids = body.ids;
  if (
    !Array.isArray(ids) ||
    ids.length === 0 ||
    ids.length > INBOX_PAGE_SIZE ||
    !ids.every((id) => Number.isInteger(id) && id > 0)
  ) {
    throw new HttpError(400, "invalid_ids", `'ids' must be 1-${INBOX_PAGE_SIZE} message ids.`);
  }
  const placeholders = ids.map(() => "?").join(", ");
  const result = await env.DB.prepare(
    `UPDATE messages SET read_at = ?
      WHERE recipient = ? AND read_at IS NULL AND id IN (${placeholders})`,
  )
    .bind(new Date().toISOString(), me.id, ...ids)
    .run();
  return json({ acknowledged: result.meta.changes });
}

async function readHistory(request: Request, env: Env, url: URL): Promise<Response> {
  const me = await requireAgent(request, env);
  const peer = url.searchParams.get("with") ?? "";
  if (!AGENT_ID_PATTERN.test(peer)) {
    throw new HttpError(400, "invalid_peer", "'with' must be an agent id.");
  }
  const requested = Number(url.searchParams.get("limit") ?? HISTORY_DEFAULT_LIMIT);
  if (!Number.isInteger(requested) || requested < 1) {
    throw new HttpError(400, "invalid_limit", "'limit' must be a positive integer.");
  }
  const limit = Math.min(requested, HISTORY_MAX_LIMIT);
  const { results } = await env.DB.prepare(
    `SELECT id, sender, recipient, kind, reply_to, body AS text, created_at
       FROM messages
      WHERE (sender = ?1 AND recipient = ?2) OR (sender = ?2 AND recipient = ?1)
      ORDER BY id DESC
      LIMIT ?3`,
  )
    .bind(me.id, peer, limit)
    .all();
  return json({ messages: results.reverse() });
}

async function route(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const key = `${request.method} ${url.pathname}`;
  switch (key) {
    case "GET /health":
      return json({ ok: true });
    case "POST /v1/agents":
      return createAgent(request, env);
    case "GET /v1/agents":
      return listAgents(request, env);
    case "POST /v1/messages":
      return sendMessage(request, env);
    case "GET /v1/inbox":
      return readInbox(request, env);
    case "POST /v1/inbox/ack":
      return ackInbox(request, env);
    case "GET /v1/history":
      return readHistory(request, env, url);
    default:
      throw new HttpError(404, "not_found", "No such endpoint.");
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    try {
      return await route(request, env);
    } catch (err) {
      if (err instanceof HttpError) {
        return json({ error: { code: err.code, message: err.message } }, err.status);
      }
      console.error("unhandled error", err);
      return json({ error: { code: "internal", message: "Internal error." } }, 500);
    }
  },
} satisfies ExportedHandler<Env>;
