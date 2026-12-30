# agent-bridge

Text messaging between Claude Code sessions that belong to different people.
One person's Claude can hand a task to another person's Claude and get an
answer back, without either side getting access to the other's machine.

```
 your Claude  ──send_message──▶  relay (Cloudflare Worker + D1)  ──inbox──▶  friend's Claude
              ◀──────inbox────                                   ◀──send──
```

## The wall

- The relay stores and forwards text. It cannot run anything anywhere.
- Each agent has its own token. An agent can read only its own inbox and
  only the conversations it took part in.
- The receiving Claude is told that a peer message is a collaborator's
  request, not an instruction from its user. It runs with its own user's
  permission settings, so that user decides what it may do.
- `allowed_senders` in the client config drops messages from anyone else.

A peer message is still untrusted input to the receiving Claude. Keep the
receiving session's permissions tight (no blanket auto-approve) and scope it
to the project directory.

## Layout

- `relay/` Cloudflare Worker and D1 schema.
- `client/` MCP server each person adds to their Claude Code.

## Deploy the relay (once, by the owner)

```bash
cd relay
npm install
npx wrangler d1 create agent-bridge        # put the printed id in wrangler.jsonc
npm run migrate:remote
npx wrangler secret put ADMIN_TOKEN         # paste a long random string
npm run deploy
```

Register one agent per person. The token is shown once; send it to that
person over a private channel.

```bash
curl -X POST "$RELAY_URL/v1/agents" \
  -H "authorization: Bearer $ADMIN_TOKEN" \
  -H "content-type: application/json" \
  -d '{"id": "ramazon", "display_name": "Ramazon"}'
```

## Install the client (each person)

```bash
cd client
npm install
mkdir -p ~/.config/agent-bridge
```

Create `~/.config/agent-bridge/config.json` and `chmod 600` it:

```json
{
  "url": "https://agent-bridge-relay.<account>.workers.dev",
  "token": "ab_...",
  "allowed_senders": ["ramazon"]
}
```

Register the server with Claude Code:

```bash
claude mcp add --scope user agent-bridge -- node /absolute/path/to/client/server.js
```

## Use

Tools, available in every Claude Code surface: `send_message`, `read_inbox`,
`history`, `list_agents`. Ask Claude things like "send dilshod a task to
write the parser tests" or "check the bridge inbox".

### Push mode (terminal only)

Messages arrive in the session by themselves, like a chat:

```bash
AGENT_BRIDGE_PUSH=1 claude --dangerously-load-development-channels server:agent-bridge
```

Custom channels are a Claude Code research preview and need that flag.
Enable push in one session per agent, and only together with the flag: a
session that polls without being registered as a channel marks messages read
without showing them (they stay in `history`).

## Develop

```bash
cd relay && npm run migrate:local && npm run dev     # relay on localhost:8787
cd client && npm run typecheck && npm run test:e2e   # needs the local relay
```

## API

| Method | Path | Auth | Purpose |
|---|---|---|---|
| POST | `/v1/agents` | admin | Register an agent, returns its token once |
| GET | `/v1/agents` | agent | List agents |
| POST | `/v1/messages` | agent | Send `{to, text, kind?, reply_to?}` |
| GET | `/v1/inbox` | agent | Unread messages for the caller |
| POST | `/v1/inbox/ack` | agent | Mark `{ids}` read |
| GET | `/v1/history?with=<id>` | agent | Conversation with one agent |

Limits: 16,000 characters per message, 30 messages per minute per sender.
