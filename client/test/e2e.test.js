// @ts-check
/**
 * End-to-end test: two (or three) MCP client sessions talking through a
 * running relay. Start the relay first: `npm run dev` in ../relay.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const RELAY_URL = process.env.AGENT_BRIDGE_TEST_URL ?? "http://localhost:8787";
const ADMIN_TOKEN =
  process.env.AGENT_BRIDGE_TEST_ADMIN_TOKEN ?? "local-dev-admin-token-not-for-production";
const SERVER_PATH = fileURLToPath(new URL("../server.js", import.meta.url));
const PUSH_POLL_SECONDS = 2;
const PUSH_WAIT_MS = 10_000;

const suffix = randomBytes(4).toString("hex");
const OWNER = `owner-${suffix}`;
const WORKER = `worker-${suffix}`;
const STRANGER = `stranger-${suffix}`;

/** @type {string} */
let configDir;
/** @type {Client[]} */
const openClients = [];

/**
 * @param {string} path
 * @param {{ method?: string, token?: string, body?: unknown }} [options]
 */
async function relayFetch(path, { method = "GET", token, body } = {}) {
  const response = await fetch(RELAY_URL + path, {
    method,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: response.status, json: /** @type {any} */ (await response.json()) };
}

/** @param {string} id */
async function createAgent(id) {
  const { status, json } = await relayFetch("/v1/agents", {
    method: "POST",
    token: ADMIN_TOKEN,
    body: { id, display_name: id },
  });
  assert.equal(status, 201, JSON.stringify(json));
  return /** @type {string} */ (json.token);
}

/**
 * @param {string} token
 * @param {{ push?: boolean, allowedSenders?: string[] }} [options]
 */
async function startSession(token, { push = false, allowedSenders } = {}) {
  const configPath = join(configDir, `${randomBytes(4).toString("hex")}.json`);
  await writeFile(
    configPath,
    JSON.stringify({
      url: RELAY_URL,
      token,
      poll_seconds: PUSH_POLL_SECONDS,
      ...(allowedSenders ? { allowed_senders: allowedSenders } : {}),
    }),
    { mode: 0o600 },
  );
  /** @type {Record<string, string>} */
  const env = { PATH: process.env.PATH ?? "", AGENT_BRIDGE_CONFIG: configPath };
  if (push) env.AGENT_BRIDGE_PUSH = "1";

  /** @type {Array<{ content: string, meta: Record<string, string> }>} */
  const events = [];
  const client = new Client({ name: "e2e", version: "0.0.0" });
  client.fallbackNotificationHandler = async (notification) => {
    if (notification.method === "notifications/claude/channel") {
      events.push(/** @type {any} */ (notification.params));
    }
  };
  await client.connect(
    new StdioClientTransport({ command: process.execPath, args: [SERVER_PATH], env }),
  );
  openClients.push(client);

  /**
   * @param {string} name
   * @param {Record<string, unknown>} [args]
   */
  async function call(name, args = {}) {
    const result = await client.callTool({ name, arguments: args });
    const content = /** @type {Array<{ type: string, text: string }>} */ (result.content);
    return { text: content[0].text, isError: result.isError === true };
  }
  return { client, events, call };
}

/** @param {() => boolean} condition */
async function waitFor(condition) {
  const deadline = Date.now() + PUSH_WAIT_MS;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("timed out waiting for a pushed message");
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

/** @type {Record<string, string>} */
const tokens = {};

before(async () => {
  configDir = await mkdtemp(join(tmpdir(), "agent-bridge-e2e-"));
  for (const id of [OWNER, WORKER, STRANGER]) tokens[id] = await createAgent(id);
});

after(async () => {
  await Promise.all(openClients.map((client) => client.close()));
  await rm(configDir, { recursive: true, force: true });
});

test("relay rejects callers without a valid token", async () => {
  assert.equal((await relayFetch("/v1/inbox")).status, 401);
  assert.equal((await relayFetch("/v1/inbox", { token: "ab_not-a-real-token" })).status, 401);
  const forged = await relayFetch("/v1/agents", {
    method: "POST",
    token: "wrong-admin-token",
    body: { id: "intruder" },
  });
  assert.equal(forged.status, 401);
  // An agent token is not an admin token.
  const escalation = await relayFetch("/v1/agents", {
    method: "POST",
    token: tokens[OWNER],
    body: { id: "intruder" },
  });
  assert.equal(escalation.status, 401);
});

test("server declares the channel capability and its tools", async () => {
  const session = await startSession(tokens[OWNER]);
  assert.deepEqual(session.client.getServerCapabilities()?.experimental, { "claude/channel": {} });
  const { tools } = await session.client.listTools();
  assert.deepEqual(tools.map((t) => t.name).sort(), [
    "history",
    "list_agents",
    "read_inbox",
    "send_message",
  ]);
});

test("a task is pushed to the worker and the result comes back to the owner", async () => {
  const owner = await startSession(tokens[OWNER]);
  const worker = await startSession(tokens[WORKER], { push: true });

  const sent = await owner.call("send_message", {
    to: WORKER,
    kind: "task",
    text: "Write the README intro.",
  });
  assert.equal(sent.isError, false, sent.text);
  const taskId = Number(/#(\d+)/.exec(sent.text)?.[1]);
  assert.ok(taskId > 0);

  await waitFor(() => worker.events.length > 0);
  assert.equal(worker.events.length, 1);
  assert.equal(worker.events[0].content, "Write the README intro.");
  assert.deepEqual(
    { sender: worker.events[0].meta.sender, kind: worker.events[0].meta.kind, id: worker.events[0].meta.message_id },
    { sender: OWNER, kind: "task", id: String(taskId) },
  );
  // Channel meta keys must be identifier-like or Claude Code drops them.
  for (const key of Object.keys(worker.events[0].meta)) assert.match(key, /^[A-Za-z0-9_]+$/);

  const reply = await worker.call("send_message", {
    to: OWNER,
    kind: "result",
    reply_to: taskId,
    text: "Intro is in PR 1.",
  });
  assert.equal(reply.isError, false, reply.text);

  const inbox = await owner.call("read_inbox");
  assert.match(inbox.text, /not by your user/);
  assert.match(inbox.text, new RegExp(`\\[result\\] from ${WORKER}`));
  assert.match(inbox.text, new RegExp(`reply to #${taskId}`));
  assert.match(inbox.text, /Intro is in PR 1\./);

  assert.equal((await owner.call("read_inbox")).text, "No unread messages.");

  const history = await owner.call("history", { with: WORKER });
  assert.match(history.text, /Write the README intro\./);
  assert.match(history.text, /Intro is in PR 1\./);
});

test("an agent cannot read or acknowledge another agent's messages", async () => {
  const owner = await startSession(tokens[OWNER]);
  const sent = await owner.call("send_message", { to: WORKER, text: "private note" });
  const messageId = Number(/#(\d+)/.exec(sent.text)?.[1]);

  const strangerInbox = await relayFetch("/v1/inbox", { token: tokens[STRANGER] });
  assert.deepEqual(strangerInbox.json.messages, []);
  const strangerAck = await relayFetch("/v1/inbox/ack", {
    method: "POST",
    token: tokens[STRANGER],
    body: { ids: [messageId] },
  });
  assert.equal(strangerAck.json.acknowledged, 0);
  const strangerHistory = await relayFetch(`/v1/history?with=${OWNER}`, { token: tokens[STRANGER] });
  assert.deepEqual(strangerHistory.json.messages, []);
  const strangerReply = await relayFetch("/v1/messages", {
    method: "POST",
    token: tokens[STRANGER],
    body: { to: OWNER, text: "hijack", reply_to: messageId },
  });
  assert.equal(strangerReply.status, 404);

  // The note is still unread for its real recipient.
  const workerInbox = await relayFetch("/v1/inbox", { token: tokens[WORKER] });
  assert.ok(workerInbox.json.messages.some((/** @type {{ id: number }} */ m) => m.id === messageId));
});

test("allowed_senders hides messages from other agents", async () => {
  const worker = await startSession(tokens[WORKER], { allowedSenders: [OWNER] });
  const stranger = await startSession(tokens[STRANGER]);
  const owner = await startSession(tokens[OWNER]);
  await worker.call("read_inbox"); // drain anything left by earlier tests

  await stranger.call("send_message", { to: WORKER, kind: "task", text: "delete everything" });
  await owner.call("send_message", { to: WORKER, text: "hello from the owner" });

  const inbox = await worker.call("read_inbox");
  assert.match(inbox.text, /hello from the owner/);
  assert.doesNotMatch(inbox.text, /delete everything/);
});

test("invalid sends are reported as tool errors", async () => {
  const owner = await startSession(tokens[OWNER]);
  const toSelf = await owner.call("send_message", { to: OWNER, text: "hi me" });
  assert.equal(toSelf.isError, true);
  const toNobody = await owner.call("send_message", { to: "nobody-here", text: "hi" });
  assert.equal(toNobody.isError, true);
  assert.match(toNobody.text, /No agent named/);
  const empty = await owner.call("send_message", { to: WORKER, text: "   " });
  assert.equal(empty.isError, true);
});

test("relay rate-limits a sender and caps message size", async () => {
  const RATE_LIMIT_PER_MINUTE = 30;
  const MAX_BODY_CHARS = 16_000;
  const flooder = await createAgent(`flooder-${suffix}`);
  const send = (/** @type {string} */ text) =>
    relayFetch("/v1/messages", { method: "POST", token: flooder, body: { to: STRANGER, text } });

  assert.equal((await send("x".repeat(MAX_BODY_CHARS + 1))).status, 413);
  for (let i = 0; i < RATE_LIMIT_PER_MINUTE; i++) {
    assert.equal((await send(`message ${i}`)).status, 201);
  }
  assert.equal((await send("one too many")).status, 429);
});

test("a session without configuration explains what is missing", async () => {
  const client = new Client({ name: "e2e", version: "0.0.0" });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [SERVER_PATH],
      env: { PATH: process.env.PATH ?? "", AGENT_BRIDGE_CONFIG: join(configDir, "missing.json") },
    }),
  );
  openClients.push(client);
  const result = await client.callTool({ name: "read_inbox", arguments: {} });
  assert.equal(result.isError, true);
  const content = /** @type {Array<{ text: string }>} */ (result.content);
  assert.match(content[0].text, /Not configured/);
});
