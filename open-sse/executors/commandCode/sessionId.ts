/**
 * Conversation-stable session identity for Command Code: the `CommandCode-Session-Id` header of
 * the `/provider/v1` endpoints (required there from 2026-12-23 23:59 UTC, 1 to 256 printable
 * ASCII characters) and the `x-session-id` / `threadId` pair of the `/alpha/generate` CLI endpoint.
 *
 * The upstream prompt cache is keyed on the session the client sends — the `x-session-id`
 * header plus the envelope `threadId`. The official CLI mints one v4 UUID per conversation and
 * reuses it on every turn; a fresh id per request makes each turn look like a new conversation
 * and forces a full prefix re-cache. So the id is derived, not randomized:
 *
 *   1. an explicit client session (`prompt_cache_key`, then the native `CommandCode-Session-Id`
 *      header, then the shared header/body session fields incl. Claude Code `metadata.user_id`)
 *      — reused as-is when it is already a UUID, hashed into UUID shape otherwise;
 *   2. otherwise the conversation-stable prefix (system text + first user turn), which does not
 *      change while later turns are appended;
 *   3. a random UUID only when there is nothing to key on.
 *
 * Every hashed id is salted with the tenant key (connection id, else API key), so two OmniRoute
 * connections sending the same opening never present the same upstream session. The raw client
 * session and tenant key only ever feed the hash; neither is logged nor sent upstream unhashed
 * (a client-supplied UUID is the one exception — it already is a session id of the CLI's shape).
 */

import { createHash, randomUUID } from "node:crypto";
import { resolveOpencodeSessionIdentity } from "../../utils/opencodeSessionIdentity.ts";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HASH_NAMESPACE = "omniroute:commandcode:";
const MAX_CLIENT_SESSION_LENGTH = 256;

/** Session header of the `/provider/v1` endpoints. */
export const COMMAND_CODE_SESSION_HEADER = "CommandCode-Session-Id";

type JsonRecord = Record<string, unknown>;

export interface CommandCodeSessionInput {
  /** Request body as the client shaped it; carries explicit client session fields. */
  body: unknown;
  /**
   * The normalized `system` text and `messages` that get hashed: the CLI envelope `params`, or
   * `providerConversationParams()` of a provider-path body.
   */
  params: { system?: unknown; messages?: unknown };
  /** Original client request headers (header-borne sessions win over body fields). */
  clientHeaders?: Record<string, string> | null;
  /** Per-tenant salt: the connection id, else the API key. Only ever hashed. */
  tenantKey: string;
}

/** True when the value is a UUID the Command Code envelope accepts as `threadId`. */
export function isCommandCodeThreadId(value: unknown): value is string {
  return typeof value === "string" && UUID_RE.test(value.trim());
}

/** Shape a sha256 digest as an RFC 4122 v4 UUID (version + variant bits set). */
function toV4Uuid(digest: Buffer): string {
  const bytes = Buffer.from(digest.subarray(0, 16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function hashedId(kind: string, tenantKey: string, value: string): string {
  return toV4Uuid(
    createHash("sha256")
      .update(`${HASH_NAMESPACE}${kind}\0`)
      .update(tenantKey)
      .update("\0")
      .update(value)
      .digest()
  );
}

/**
 * Client-supplied `CommandCode-Session-Id`, any casing. The texts "null" and "undefined" mean the
 * client never set its variable; the upstream refuses them, and keying on them would merge
 * unrelated conversations.
 */
function nativeSessionHeader(
  clientHeaders: Record<string, string> | null | undefined
): string | undefined {
  for (const [name, value] of Object.entries(clientHeaders ?? {})) {
    if (name.toLowerCase() !== COMMAND_CODE_SESSION_HEADER.toLowerCase()) continue;
    if (typeof value !== "string") continue;
    const id = value.trim();
    if (!id || id.length > MAX_CLIENT_SESSION_LENGTH) continue;
    if (/[\u0000-\u001f\u007f]/.test(id) || /^(?:null|undefined)$/i.test(id)) continue;
    return id;
  }
  return undefined;
}

function explicitClientSession(
  body: unknown,
  clientHeaders: Record<string, string> | null | undefined
): string | undefined {
  const input = body && typeof body === "object" ? (body as JsonRecord) : undefined;
  const cacheKey = input?.prompt_cache_key;
  if (typeof cacheKey === "string" && cacheKey.length <= MAX_CLIENT_SESSION_LENGTH) {
    const trimmed = cacheKey.trim();
    if (trimmed) return trimmed;
  }
  return nativeSessionHeader(clientHeaders) ?? resolveOpencodeSessionIdentity(clientHeaders, body);
}

/** System text + first user turn of the CLI params; null when both are empty. */
function conversationPrefix(params: CommandCodeSessionInput["params"]): string | null {
  const system = typeof params.system === "string" ? params.system : "";
  const messages = Array.isArray(params.messages) ? params.messages : [];
  const firstUser = messages.find(
    (message): message is JsonRecord =>
      !!message && typeof message === "object" && (message as JsonRecord).role === "user"
  );
  const firstUserContent = firstUser ? JSON.stringify(firstUser.content ?? "") : "";
  if (!system && !firstUserContent) return null;
  return `${system}\0${firstUserContent}`;
}

function isJsonRecord(value: unknown): value is JsonRecord {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/** Text of a string or `text` / `input_text` content parts; "" for anything else. */
function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter(isTextPart)
    .map((part) => part.text)
    .filter(Boolean)
    .join("\n");
}

function isTextPart(part: unknown): part is JsonRecord & { text: string } {
  if (!isJsonRecord(part) || typeof part.text !== "string") return false;
  return part.type === "text" || part.type === "input_text";
}

/**
 * Content as it counts for the id. Text-only content is its plain text, because clients may send
 * the same opening as a string on one turn and as blocks on another. Other content keeps its parts
 * without `cache_control`, a marker Claude-format clients move to the newest turns.
 */
function identityContent(content: unknown): unknown {
  if (!Array.isArray(content) || content.length === 0) return content;
  if (content.every(isTextPart)) return contentText(content);
  return content.map((part) => {
    if (!isJsonRecord(part) || !("cache_control" in part)) return part;
    const { cache_control: _marker, ...rest } = part;
    return rest;
  });
}

/**
 * Normalize a `/provider/v1` request body (Chat, Messages or Responses) into the
 * `{ system, messages }` shape `commandCodeSessionId()` hashes.
 */
export function providerConversationParams(body: unknown): {
  system?: string;
  messages: JsonRecord[];
} {
  if (!isJsonRecord(body)) return { messages: [] };
  let turns: unknown = body.messages;
  if (turns === undefined) {
    turns = typeof body.input === "string" ? [{ role: "user", content: body.input }] : body.input;
  }
  const messages = (Array.isArray(turns) ? turns : []).filter(isJsonRecord).map((turn) => ({
    role: turn.role,
    content: identityContent(turn.content),
  }));
  // Only what precedes the first user turn: a system note added later must not change the id.
  const firstUser = messages.findIndex((turn) => turn.role === "user");
  const system = [
    contentText(body.system),
    contentText(body.instructions),
    ...messages
      .slice(0, firstUser === -1 ? undefined : firstUser)
      .filter((turn) => turn.role === "system" || turn.role === "developer")
      .map((turn) => contentText(turn.content)),
  ]
    .filter(Boolean)
    .join("\n\n");
  return system ? { system, messages } : { messages };
}

/**
 * The id to send as `CommandCode-Session-Id` on the provider endpoints, and as both `x-session-id`
 * and envelope `threadId` on the CLI fallback.
 * Same conversation + same tenant ⇒ same id; anything else ⇒ a different id.
 */
export function commandCodeSessionId(input: CommandCodeSessionInput): string {
  const client = explicitClientSession(input.body, input.clientHeaders);
  if (client) {
    if (isCommandCodeThreadId(client)) return client.trim().toLowerCase();
    return hashedId("client", input.tenantKey, client);
  }

  const prefix = conversationPrefix(input.params);
  if (prefix === null) return randomUUID();
  return hashedId("prefix", input.tenantKey, prefix);
}
