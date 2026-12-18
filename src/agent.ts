import OpenAI from "openai";
import type {
  ChatCompletionMessageParam,
  ChatCompletionMessageToolCall,
} from "openai/resources/chat/completions";
import { Config } from "./config.js";
import type { Endpoint } from "./config.js";
import { parallelBatch, runTool, secretNamesIn, toolDefinitions } from "./tools.js";
import type { ToolResult } from "./tools.js";
import { getSecret, hasSecret, isValidName, normaliseName, redact, setSecret, trackSecret } from "./secrets.js";
import { systemPrompt } from "./instructions.js";
import {
  AttachedImage,
  attachImage,
  detachAnsweredImages,
  hasImagePart,
  imageParts,
} from "./image.js";

/**
 * How many times one turn may be resumed after the connection drops mid-reply.
 *
 * Each resume keeps the text already received and asks the model to continue,
 * so a single drop costs nothing visible. A connection that dies every time
 * would otherwise spin forever, so the turn fails explicitly instead.
 */
const MAX_INTERRUPTIONS = 3;

/**
 * A request the provider refused before the turn began, so nothing of it
 * happened.
 *
 * The distinction matters to the caller: a turn that dies *after* being
 * accepted leaves a user message worth keeping in the history, but one that was
 * never accepted leaves nothing, and keeping its message is actively harmful --
 * it appends to the very history that was rejected, so every retry makes the
 * session worse (see #66).
 *
 * Tagged rather than sniffed from the message text, because the caller must not
 * have to parse provider prose to decide whether to write to a session file.
 */
export class RequestRejectedError extends Error {
  constructor(
    readonly status: number | undefined,
    message: string,
    /** True when the provider rejected the request itself, not its content. */
    readonly malformedHistory: boolean
  ) {
    super(message);
    this.name = "RequestRejectedError";
  }
}

/**
 * Whether a failed request left no trace of a turn.
 *
 * A request rejected with a 4xx before any stream event means the provider
 * never ran it: no reply was lost, because none was started. Transient
 * statuses (429, 500, 503) are excluded even though they are 4xx/5xx -- those
 * are upstream failures the retry helper already handles, and the turn is
 * genuinely in doubt rather than plainly refused.
 */
/**
 * How long a 429 or 503 asks to be waited out, in milliseconds.
 *
 * Providers say so in one of three places and none is universal:
 *
 *  - `Retry-After`, the standard header, in seconds (or an HTTP date).
 *  - `x-ratelimit-reset-*` / `x-ratelimit-reset`, also seconds.
 *  - The body. Gemini's `RESOURCE_EXHAUSTED` message spells out both the quota
 *    window ("per minute") and a concrete delay ("Please retry in 30.5s"), and
 *    its free tier's per-minute limits are what a burst of screenshot questions
 *    hits.
 *
 * Returns null when the provider says nothing, in which case the caller falls
 * back to its own backoff. Capped by the caller, not here.
 */
/**
 * The longest coda will wait inside a turn.
 *
 * A provider can ask for minutes; holding a turn open that long looks like a
 * hang, and the user cannot cancel a sleep. Past this the request fails with an
 * explanation instead, which is honest and immediate.
 */
const MAX_RETRY_WAIT_MS = 30_000;

export function retryHintMs(err: any): number | null {
  const headers = err?.headers ?? err?.response?.headers;
  const header = (name: string): string | null => {
    try {
      if (!headers) return null;
      // The SDK's Headers mirrors the fetch one, but a plain object is possible
      // too; both support get() or a lower-cased index.
      if (typeof headers.get === "function") return headers.get(name);
      return headers[name] ?? headers[name.toLowerCase()] ?? null;
    } catch {
      return null;
    }
  };

  const seconds = (v: string | null): number | null => {
    if (!v) return null;
    const n = Number(v);
    return Number.isFinite(n) && n >= 0 ? n * 1000 : null;
  };

  const after = seconds(header("retry-after"));
  if (after !== null) return after;

  for (const name of [
    "x-ratelimit-reset-requests",
    "x-ratelimit-reset-tokens",
    "x-ratelimit-reset",
  ]) {
    const ms = seconds(header(name));
    if (ms !== null) return ms;
  }

  // The body: "Please retry in 30.5s" is the clearest signal there is. Read it
  // from the provider's own error object when the SDK discarded it -- Gemini's
  // array-shaped errors arrive as "no body" otherwise.
  const message = providerMessage(err) || String(err?.message ?? "");
  const inMessage = /retry in ([0-9]+(?:\.[0-9]+)?)\s*s/i.exec(message);
  if (inMessage) {
    const n = Number(inMessage[1]);
    if (Number.isFinite(n)) return Math.round(n * 1000);
  }
  return null;
}

/**
 * A one-line explanation of *why* a request was refused, for the user.
 *
 * A bare 429 reads as a billing problem and sends people to check their
 * balance; Gemini's per-minute rate limit is neither billing nor an outage. The
 * provider usually says which it is, so say it back rather than making them
 * guess.
 */
/**
 * The provider's own error object, when the SDK lost it.
 *
 * Google's OpenAI-compatible endpoint returns errors as a JSON **array** --
 * `[{"error": {"code": 429, "message": "…", "status": "RESOURCE_EXHAUSTED"}}]`
 * -- where the SDK expects `{"error": …}`. It finds no `error` key, decides
 * there is no body, and reports a bare `429 status code (no body)`: the
 * provider's explanation of *what* was limited and *when* to retry is thrown
 * away before anything can use it.
 *
 * This digs the object out of whatever the SDK left on the error, so the
 * message and the retry hint survive.
 */
/**
 * Provider messages recovered from raw error bodies, keyed by status+request id.
 *
 * The SDK discards bodies it cannot parse, and Google's OpenAI-compatible
 * endpoint returns `[{error: {...}}]` -- an array where the SDK expects an
 * object -- so the explanation is gone by the time anything downstream can look
 * at `err`. A plain `err.error` is `undefined` and the message reads
 * "429 status code (no body)".
 *
 * Rather than discard it too, the body is read once here and kept. Keyed
 * loosely because the error and the response are joined only by the request;
 * a handful of entries is all that can be in flight, and old ones are dropped.
 */
const recoveredBodies = new Map<string, any>();

function bodyKey(res: Response, text: string): string {
  return `${res.status}\u0000${text.slice(0, 200)}`;
}

/**
 * `fetch` for the OpenAI clients that remembers unparseable error bodies.
 *
 * Wraps the platform fetch rather than replacing it: the response is handed to
 * the SDK untouched, and the clone is read only when the status is an error --
 * so a successful stream costs nothing beyond a clone.
 */
export function recordingFetch(): typeof fetch {
  return (async (input: any, init?: any) => {
    const res = await globalThis.fetch(input, init);
    if (res.ok) return res;
    try {
      const copy = res.clone();
      const text = await copy.text();
      if (text) {
        recoveredBodies.set(bodyKey(res, text), text);
        // Bound the map: these are only ever read moments after the error.
        if (recoveredBodies.size > 32) {
          const first = recoveredBodies.keys().next().value;
          if (first !== undefined) recoveredBodies.delete(first);
        }
      }
    } catch {
      // A body that cannot be read is the situation this is trying to improve,
      // not one to fail the request over.
    }
    return res;
  }) as typeof fetch;
}

/** Parse a recovered raw body into the provider's error object, if possible. */
function parseRecovered(text: string): any {
  try {
    const j = JSON.parse(text);
    const first = Array.isArray(j) ? j[0] : j;
    if (first && typeof first === "object") {
      return first.error && typeof first.error === "object" ? first.error : first;
    }
  } catch {
    // Not JSON -- some providers send plain text. Hand it back as the message.
    return text.trim() ? { message: text.trim() } : null;
  }
  return null;
}

export function providerError(err: any): any {
  // Bodies the SDK could not parse, kept by `recordingFetch`. Checked first:
  // when it has one it is the provider's own words, which beats a derived
  // message every time.
  if (recoveredBodies.size) {
    for (const [k, text] of recoveredBodies) {
      if (k.startsWith(`${err?.status ?? ""}\u0000`)) {
        const parsed = parseRecovered(text);
        if (parsed) return parsed;
      }
    }
  }

  const candidates = [err?.error, (err as any)?.response?.data, (err as any)?.body];
  for (const c of candidates) {
    const first = Array.isArray(c) ? c[0] : c;
    if (first && typeof first === "object") {
      if (first.error && typeof first.error === "object") return first.error;
      if (first.message || first.status || first.code) return first;
    }
  }
  return null;
}

/**
 * Everything the provider said, as one string.
 *
 * Concatenates the message with any status/code label, because Gemini puts the
 * useful part in different places: `RESOURCE_EXHAUSTED` says *what*, the
 * message says *why* and *when to retry*.
 */
function providerMessage(err: any): string {
  const e = providerError(err);
  const parts = [
    e?.message,
    e?.status,
    e?.code,
    typeof err?.message === "string" && !/status code \(no body\)/.test(err.message)
      ? err.message
      : null,
  ];
  return [...new Set(parts.filter((p): p is string => typeof p === "string" && p.trim() !== ""))]
    .join(" · ");
}

export function explainRejection(err: any): string {
  const status = err?.status ?? err?.response?.status;
  // Never pass on the SDK's "429 status code (no body)": it tells the user
  // nothing, and reads like the request was malformed rather than limited.
  const raw = providerMessage(err) || String(err?.message ?? "");
  const message = /status code \(no body\)/.test(raw) ? "" : raw.trim();
  if (status === 429) {
    const hint = retryHintMs(err);
    const when = hint !== null ? ` Retry in about ${Math.ceil(hint / 1000)}s.` : "";
    // Providers are inconsistent here: Gemini says "you exceeded your current
    // quota" for a per-minute *rate* limit, so the word "quota" proves nothing.
    // Only billing-shaped words are taken as billing, and a rate hint
    // ("per minute", "rate", "retry in 30s") overrides them.
    const billing = /billing|credit balance|insufficient|payment|paid plan/i.test(message);
    const rateish = /rate|per minute|per day|retry in|too many requests/i.test(message);
    const isBilling = billing && !rateish;
    return (
      (isBilling ? "The provider reports a quota or billing limit." : "Rate limited by the provider.") +
      when +
      (message ? `\n  ${message}` : "")
    );
  }
  return message;
}

export function isRequestRejection(err: any): boolean {
  if (err instanceof RequestRejectedError) return true;
  const status = err?.status ?? err?.response?.status;
  if (typeof status !== "number") return false;
  if (status === 429 || status === 500 || status === 503) return false;
  return status >= 400 && status < 500;
}

/**
 * Whether a provider's rejection says the *history* is unusable.
 *
 * These are the ones where re-sending the same conversation can never work, so
 * adding to it is pointless and the user needs to be told the session is
 * damaged rather than left to retry into a growing file.
 */
export function isMalformedHistoryError(err: any): boolean {
  const msg = String(err?.message ?? "");
  return (
    /tool_call_id/i.test(msg) ||
    /tool_calls.*must be followed/i.test(msg) ||
    /insufficient tool messages/i.test(msg)
  );
}

export const SYSTEM_PROMPT = `You are a coding assistant running in a terminal.
You can read, write, and edit files, list directories, and run shell commands.
Prefer small, focused edits. Explain briefly what you are doing before using tools.
When you are done, give a short summary of what changed.`;

/**
 * How much history may be sent in one request, in characters.
 *
 * The whole history is re-sent on every step of the agent loop, so a session
 * that runs long enough eventually exceeds the model's context window -- and
 * once it does, every later request fails the same way ("maximum context
 * length is N tokens, however you requested M"), which strands the session
 * permanently. `~4 chars per token` makes 3.2M characters roughly 800k tokens:
 * comfortably inside a 1M-token window while leaving room for the reply and the
 * tool definitions. Override with CODA_MAX_CONTEXT_CHARS for a smaller model.
 */
export const MAX_CONTEXT_CHARS = (() => {
  const raw = Number(process.env.CODA_MAX_CONTEXT_CHARS);
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 3_200_000;
})();

/** Rough token estimate for a message, counting tool calls and image parts. */
function messageChars(m: ChatCompletionMessageParam): number {
  const any = m as any;
  let n = typeof any.content === "string" ? any.content.length : 0;
  if (Array.isArray(any.content)) n += JSON.stringify(any.content).length;
  if (any.tool_calls) n += JSON.stringify(any.tool_calls).length;
  return n;
}

/**
 * Whether a tool call's `arguments` string is complete, parseable JSON.
 *
 * An absent or empty string is valid: a call that takes no arguments may
 * legitimately send either. Anything that fails to parse is treated as
 * truncated, which is what a provider cutting a reply off at the output-token
 * cap produces.
 */
export function isValidJson(args: unknown): boolean {
  if (args === undefined || args === null || args === "") return true;
  if (typeof args !== "string") return false;
  try {
    JSON.parse(args);
    return true;
  } catch {
    return false;
  }
}

/**
 * Drop the oldest messages until the history fits `maxChars`.
 *
 * The system prompt and the newest message are always kept: the system prompt
 * holds the instructions, and the newest message is the one being answered. The
 * cut is made at a turn boundary rather than mid-exchange, so the history never
 * begins with a `tool` message whose `assistant` tool_calls were dropped --
 * providers reject that outright.
 *
 * Dropping history loses context, so this is a floor, not a strategy: tool
 * output is capped at the source (see `MAX_TOOL_OUTPUT_CHARS`) and this only
 * has to catch the slow accumulation of many ordinary turns.
 */
export function trimHistory(
  messages: ChatCompletionMessageParam[],
  maxChars = MAX_CONTEXT_CHARS
): ChatCompletionMessageParam[] {
  let total = messages.reduce((n, m) => n + messageChars(m), 0);
  if (total <= maxChars || messages.length <= 2) return messages;

  const keep = [...messages];
  // Index 0 is the system prompt; never drop it. Drop from index 1 upward.
  while (total > maxChars && keep.length > 2) {
    const dropped = keep.splice(1, 1)[0];
    total -= messageChars(dropped);
    // A leading `tool` message belongs to an assistant turn that is now gone;
    // drop it too rather than send an orphan the provider will reject.
    while (keep.length > 2 && keep[1].role === "tool") {
      total -= messageChars(keep.splice(1, 1)[0]);
    }
  }
  return keep;
}

/**
 * Fraction of the ceiling at which compaction replaces old turns with a
 * summary. Below this, history is left alone: re-sending it is cheap when the
 * provider caches the prefix, and the recent turns are usually the ones that
 * matter.
 *
 * Measured against real sessions, history grows ~2.8k tokens/turn, so the
 * default ceiling is only reached after ~285 turns. That is why compaction is
 * off by default: for a cheap model it saves cents, and every compaction
 * discards context and invalidates the provider's cache prefix.
 */
export const DEFAULT_COMPACT_AT = 0.75;

/** Fraction of the kept history that stays verbatim after a compaction. */
const COMPACT_KEEP_FRACTION = 0.2;

/**
 * Split `messages` at a turn boundary near `splitAt`.
 *
 * Returns the messages that would be summarised and the ones kept verbatim.
 * The system prompt (index 0) always stays. The split never lands between an
 * `assistant` turn carrying tool_calls and its `tool` results, because most
 * providers reject an orphaned `tool` message outright.
 */
export function splitForCompaction(
  messages: ChatCompletionMessageParam[],
  splitAt: number
): { older: ChatCompletionMessageParam[]; keep: ChatCompletionMessageParam[] } {
  if (messages.length <= 2) return { older: [], keep: messages };

  let cut = Math.max(1, Math.min(splitAt, messages.length - 1));
  // Walk backwards to a `user` message: a turn starts there, so the kept tail
  // begins with a real request rather than a bare tool result.
  let guard = 0;
  while (cut > 1 && messages[cut].role !== "user" && guard++ < messages.length) cut--;
  if (cut <= 1) return { older: [], keep: messages };

  return { older: messages.slice(1, cut), keep: messages.slice(cut) };
}

/**
 * Replace the oldest part of the history with a summary message.
 *
 * The result is `[system, summary, ...recent]`. The summary is an ordinary
 * user-role message rather than a fake tool result or a second system message:
 * several OpenAI-compatible backends reject those shapes mid-array.
 *
 * `summarise` is injected so this can be tested without a model call.
 */
export async function compactHistory(
  messages: ChatCompletionMessageParam[],
  summarise: (older: ChatCompletionMessageParam[]) => Promise<string>,
  maxChars = MAX_CONTEXT_CHARS,
  compactAt = DEFAULT_COMPACT_AT
): Promise<ChatCompletionMessageParam[]> {
  const total = messages.reduce((n, m) => n + messageChars(m), 0);
  if (total <= maxChars * compactAt) return messages;

  // Keep roughly the last KEEP_FRACTION of the budget verbatim.
  const keepChars = Math.floor(maxChars * COMPACT_KEEP_FRACTION);
  let acc = 0;
  let splitIndex = messages.length;
  for (let i = messages.length - 1; i > 0; i--) {
    acc += messageChars(messages[i]);
    if (acc > keepChars) {
      splitIndex = i;
      break;
    }
  }

  const { older, keep } = splitForCompaction(messages, splitIndex);
  if (older.length === 0) return messages;

  let summary: string;
  try {
    summary = (await summarise(older)).trim();
  } catch {
    // A failed summary must not break the turn: fall back to the plain trim,
    // which is the existing behaviour and still prevents overflow.
    return trimHistory(messages, maxChars);
  }
  if (!summary) return trimHistory(messages, maxChars);

  return [
    messages[0],
    {
      role: "user",
      content:
        `Summary of earlier work in this session (original messages were ` +
        `compacted to save context):\n\n${summary}`,
    },
    ...keep,
  ];
}

/**
 * Events emitted while the agent works. The UI layer decides how to render
 * them; the agent never writes to stdout directly.
 */
/**
 * Token usage for one assistant turn, as the provider reported it.
 *
 * Only counters and low-cardinality labels -- never message text. A session
 * file is plain JSON written on every turn, so anything here is on disk and
 * re-sent as history; counts are safe, content is not.
 *
 * `unknown: true` means the provider sent no usage for this turn. That is
 * distinct from zero: providers only report usage when asked, and not all of
 * them honour the request, so a turn with no numbers must not be reported as
 * a turn that used nothing.
 */
export interface TurnUsage {
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
  /**
   * Provider-specific extras, kept because they are what makes cost accurate:
   * DeepSeek reports `prompt_cache_hit_tokens` and `reasoning_tokens`, which
   * decide the real bill. Flat numbers only, so the shape stays predictable.
   */
  details?: Record<string, number>;
  /** The model that answered, as the provider named it. */
  model?: string;
  /** True when the provider sent no usage at all for this turn. */
  unknown?: boolean;
}

/**
 * Turn a provider's usage object into `TurnUsage`.
 *
 * Every numeric leaf is kept under `details` with a flattened dotted key, so a
 * provider's extra counters survive without this module having to know them:
 * DeepSeek's `prompt_tokens_details.cached_tokens` becomes
 * `prompt_tokens_details.cached_tokens`. Only numbers are taken -- an unknown
 * provider could put anything here, and none of it should reach a session file
 * unless it is a count.
 */
export function normaliseUsage(raw: any, model?: string): TurnUsage {
  const num = (v: any): number | undefined =>
    typeof v === "number" && Number.isFinite(v) ? v : undefined;

  const out: TurnUsage = {};
  const prompt = num(raw?.prompt_tokens);
  const completion = num(raw?.completion_tokens);
  const total = num(raw?.total_tokens);
  if (prompt !== undefined) out.promptTokens = prompt;
  if (completion !== undefined) out.completionTokens = completion;
  if (total !== undefined) out.totalTokens = total;
  if (model) out.model = model;

  const details: Record<string, number> = {};
  const walk = (value: any, prefix: string) => {
    for (const [k, v] of Object.entries(value ?? {})) {
      const key = prefix ? `${prefix}.${k}` : k;
      const n = num(v);
      if (n !== undefined) {
        // The three counters above are not repeated in `details`.
        if (!["prompt_tokens", "completion_tokens", "total_tokens"].includes(key)) details[key] = n;
      } else if (v && typeof v === "object" && !Array.isArray(v)) {
        walk(v, key);
      }
    }
  };
  walk(raw, "");
  if (Object.keys(details).length) out.details = details;

  return out;
}

export type AgentEvent =
  | { type: "usage"; usage: TurnUsage }
  | { type: "text"; text: string }
  | { type: "tool_start"; name: string; args: any }
  | { type: "tool_result"; name: string; ok: boolean; output: string }
  | { type: "steer"; text: string }
  | { type: "done" }
  | { type: "error"; message: string };

/** One tool call as the model asked for it, with its arguments parsed. */
export interface ParsedToolCall {
  id: string;
  name: string;
  args: any;
}

/**
 * Run one response's tool calls, emitting `tool_start`/`tool_result` in
 * **request order** and returning results in that same order.
 *
 * Read-only calls are started together (see `parallelBatch`); the rest run
 * serially. Results are awaited in request order, so a slow first call still
 * holds back the later ones even if they finished long ago -- the alternative
 * is a transcript whose rows arrive out of the order the model wrote them in.
 *
 * `run` is injected rather than imported so this can be tested without
 * performing real tool calls; `Agent` passes `runTool`.
 */
export async function runToolCalls(
  calls: ParsedToolCall[],
  emit: (ev: AgentEvent) => void,
  run: (name: string, args: any) => Promise<ToolResult>,
  parallel = true,
  onRunning: (running: number) => void = () => {}
): Promise<
  Array<{
    id: string;
    name: string;
    ok: boolean;
    output: string;
    attach?: string[];
    newSession?: { title?: string; preamble?: string };
  }>
> {
  const batch = parallel ? parallelBatch(calls) : [];

  // Announce every call before any of them runs, so the transcript shows the
  // whole request even while the first result is still pending.
  for (const call of calls) emit({ type: "tool_start", name: call.name, args: call.args });

  // Start the batch now; do not await yet. Batched calls are in flight
  // immediately; the rest start one at a time below, in request order.
  const started = new Map<number, Promise<ToolResult>>();
  for (const i of batch) started.set(i, run(calls[i].name, calls[i].args));

  // How many calls are in flight right now. Reported through `onRunning` so
  // the status bar can show a live count -- including for a session the user
  // has switched away from, whose events never reach the current view.
  let running = batch.length;
  onRunning(running);

  const results: Array<{
    id: string;
    name: string;
    ok: boolean;
    output: string;
    attach?: string[];
    newSession?: { title?: string; preamble?: string };
  }> = [];
  for (let i = 0; i < calls.length; i++) {
    const call = calls[i];
    let pending = started.get(i);
    if (!pending) {
      // Not batched: start it now, in order. Everything before it has already
      // finished, so it is the only call in flight.
      pending = run(call.name, call.args);
      running++;
      onRunning(running);
    }
    const result = await pending;
    running--;
    onRunning(running);
    emit({ type: "tool_result", name: call.name, ok: result.ok, output: result.output });
    results.push({
      id: call.id,
      name: call.name,
      ok: result.ok,
      output: result.output,
      ...(result.attach?.length ? { attach: result.attach } : {}),
      // Carried out of `runToolCalls` so the caller can act on it. Creating the
      // session needs the app's terminal; nothing at this level has one.
      ...(result.newSession ? { newSession: result.newSession } : {}),
    });
  }
  return results;
}

export class Agent {
  private client: OpenAI;
  messages: ChatCompletionMessageParam[];
  /**
   * Tool calls currently running in the turn in flight (0 when idle).
   *
   * The status bar needs this for *any* session, including one whose turn
   * started before the user switched to it -- that session's events never reach
   * the current view, so a counter maintained only from the event stream would
   * read 0. `runToolCalls` reports progress through `onRunning`, and the turn
   * resets it to 0 in `finally` so a failed turn cannot leave it stuck.
   */
  runningTools = 0;
  /**
   * Bumped every time `runningTools` changes. Lets the status bar tell "no
   * tools running, but this is the run that just finished" from "no tools
   * running because a new run has not started yet".
   */
  toolSeq = 0;
  /**
   * The most calls that have been in flight at once since tools went idle.
   *
   * Rendering is frame-based, so a batch can start and finish entirely between
   * two frames and `runningTools` never gets observed non-zero. The status bar
   * lingers a count after the tools finish, and this is the number it should
   * show: how many were in flight at the busiest moment of the run.
   *
   * Reset when a run starts -- `runningTools` going from 0 to non-zero -- so it
   * describes the current run rather than the whole turn.
   */
  toolPeak = 0;

  private visionClient: OpenAI;
  /**
   * Clients for the alternative endpoints in `endpoints.json`, built on first
   * use and keyed by endpoint name.
   *
   * Built lazily rather than in the constructor so a missing vault entry only
   * fails when that endpoint is actually chosen -- an endpoint whose key was
   * deleted must not stop the app starting on the endpoint that works.
   */
  private endpointClients = new Map<string, OpenAI>();
  /** The endpoint chosen for this session; null means the `CODA_*` one. */
  private endpointName: string | null = null;

  constructor(
    private config: Config,
    messages?: ChatCompletionMessageParam[]
  ) {
    // Use the runtime's built-in fetch rather than the SDK's default.
    //
    // openai@4 keeps a node-fetch@2 fallback for old Node versions and uses it
    // whenever no `fetch` is supplied. On Node 20.19.2 that combination breaks
    // streaming: node-fetch's chunked-response handling ends one chunk early
    // and raises `ERR_STREAM_PREMATURE_CLOSE` ("Premature close") at the end of
    // every reply -- plain and tool-calling alike. The text has already
    // streamed by then, but the turn is recorded as failed, so the tool never
    // runs and the unanswered prompt is re-sent on the next turn.
    //
    // Node 18+ has a global fetch (undici), which streams these responses
    // correctly and is what openai@5 uses by default. Passing it explicitly
    // keeps every supported Node version on the same code path.
    this.client = new OpenAI({
      apiKey: config.apiKey,
      baseURL: config.baseURL,
      fetch: recordingFetch(),
    });
    this.visionClient = new OpenAI({
      apiKey: config.visionApiKey,
      baseURL: config.visionBaseURL,
      fetch: recordingFetch(),
    });
    // A resumed session already carries its system prompt, so the user's
    // instructions are not re-applied: the history is what it was, and
    // rewriting the first message would silently change a past conversation.
    this.messages = messages ?? [
      { role: "system", content: systemPrompt(SYSTEM_PROMPT) },
    ];
  }

  /**
   * True if any message so far carries an image. Routing is per request rather
   * than per session so one conversation can mix text and screenshots.
   *
   * Note this stays true for the rest of the session: once an image is in the
   * history it is re-sent with every request, so the vision model must keep
   * handling the conversation or the model would lose that context.
   */
  /**
   * Text the user typed while a turn was running, waiting to be folded into
   * the next request. The whole history is re-sent on every loop iteration, so
   * anything appended here reaches the model at the next checkpoint -- between
   * tool calls -- rather than waiting for the turn to finish.
   */
  private pendingSteers: string[] = [];

  /** Queue a mid-turn message for the running turn. */
  steer(text: string): void {
    const t = text.trim();
    if (t) this.pendingSteers.push(t);
  }

  /** Append queued steers to the history, returning the texts folded in. */
  private flushSteers(): string[] {
    if (!this.pendingSteers.length) return [];
    const queued = this.pendingSteers;
    this.pendingSteers = [];
    for (const text of queued) this.messages.push({ role: "user", content: text });
    return queued;
  }

  /**
   * Attach images a tool asked to show, on the `user` message carrying them.
   *
   * A tool cannot return pixels -- the schema allows image parts only on `user`
   * messages -- so `view_image` names the files and they are attached here,
   * right after the tool results. This is the one place an image re-enters the
   * history after a turn has been answered, and it is deliberate: the model
   * asked to see it, so this request belongs on the vision model.
   */
  private async attachForView(paths: string[]): Promise<void> {
    const parts: any[] = [{ type: "text", text: "[image shown]" }];
    for (const p of paths) {
      try {
        const img = await attachImage(p);
        for (const part of await imageParts([img])) {
          parts.push({ ...part, image_path: img.path });
        }
      } catch (err: any) {
        parts.push({ type: "text", text: `[could not show ${p}: ${err?.message ?? err}]` });
      }
    }
    if (parts.length > 1) this.messages.push({ role: "user", content: parts });
  }

  /**
   * Swap every answered image in the history for a text marker.
   *
   * Called when a turn ends. Until then the image must stay: the whole history
   * is re-sent on each step of the loop, so a turn that makes several tool
   * calls needs the pixels on every one. Once the turn is answered nothing
   * reads them again, and keeping them would keep `needsVision()` true for the
   * rest of the session -- every later text-only turn routed to the vision
   * model. `view_image` can bring an image back when it is actually wanted.
   */
  private detachImages(): void {
    for (const message of this.messages) {
      const any = message as any;
      const detached = detachAnsweredImages(any.content);
      if (detached !== any.content) any.content = detached;
    }
  }

  /**
   * Secrets the user has approved for this session, keyed by secret name.
   *
   * Per session because `coda` runs many at once: approving a credential for an
   * agent working on one project must not silently approve it for another. The
   * stored value is the approval, not the credential -- the name is all that is
   * needed to decide whether to ask again.
   */
  private approvedSecrets = new Set<string>();

  /**
   * Whether this conversation has already opened a session.
   *
   * Set when the user approves, before the app acts on it: the turn that
   * requested it may still make further tool calls, and each one must see the
   * request as spent. Never cleared -- a session that has handed off has handed
   * off, and the agent that set this is no longer the one being talked to.
   */
  openedSession = false;

  /** Names this session may spend without asking again. For the UI. */
  get approved(): string[] {
    return [...this.approvedSecrets];
  }

  /**
   * Run one tool call, gating `use_secret` behind the user's approval.
   *
   * The gate lives here rather than in `runTool` because `runTool` is a plain
   * function with no way to reach the user. It is deliberately *before* the
   * command runs and before any substitution: the prompt names the secrets and
   * the argv as the model wrote them, so nothing sensitive is needed to decide.
   *
   * A refusal returns a readable tool result instead of throwing, so the model
   * can adapt (ask the user, choose another route) rather than failing the turn.
   */
  private async runOneTool(
    name: string,
    args: any,
    emit: (ev: AgentEvent) => void
  ): Promise<ToolResult> {
    // `request_secret` asks the user for a credential the task needs. It is
    // gated too, but for a different reason than `use_secret`: not "may this be
    // spent" but "do not let this silently overwrite something already stored".
    if (name === "request_secret") return this.requestSecrets(args);

    // `new_session` is gated, and the gate is the whole feature: an agent that
    // can spawn sessions unasked could strand the user in a terminal that no
    // longer shows the conversation they were reading. The confirmation reuses
    // the `use_secret` prompt deliberately -- one approval UI, one habit.
    if (name === "new_session") return this.openNewSession(args);

    // `run_interactive` hands the *terminal* to a child, so the decision belongs
    // to the app, which owns the screen. Validate the request here, then let
    // the app ask and perform the handover; nothing has run at this point.
    if (name === "run_interactive") {
      const prepared = await runTool(name, args);
      if (!prepared.ok || !prepared.interactive) return prepared;
      const argv = prepared.interactive.argv;
      if (!this.confirm) {
        return {
          ok: false,
          output:
            "run_interactive: needs the user to hand over the terminal, and this " +
            "session cannot ask. Refused.",
        };
      }
      const summary =
        "Hand the terminal to this command until it exits?\n" +
        `  ${argv.join(" ")}\n` +
        "  coda stops drawing while it runs; your keystrokes go to it.";
      // Reuses the approval prompt deliberately: one way to be asked, one habit.
      const answer = await this.confirm(summary, []);
      if (answer === "no") {
        return {
          ok: false,
          output:
            "run_interactive: the user declined to hand over the terminal. Do not " +
            "retry in this turn; ask them how they would like to proceed.",
        };
      }
      if (!this.handOver) {
        return {
          ok: false,
          output: "run_interactive: this session cannot hand over the terminal.",
        };
      }
      return this.handOver(argv);
    }

    if (name !== "use_secret") return runTool(name, args);

    const argv: string[] = Array.isArray(args?.command) ? args.command.map(String) : [];
    // Every place a credential can travel has to be listed here, or it reaches
    // the child without the user ever being asked. `env` is the newest of them.
    const envValues =
      args?.env && typeof args.env === "object"
        ? Object.values(args.env).map(String)
        : [];
    const names = [
      ...new Set([
        ...argv.flatMap((part) => secretNamesIn(part)),
        ...(typeof args?.stdin === "string" ? secretNamesIn(args.stdin) : []),
        ...(typeof args?.secret === "string" ? [args.secret] : []),
        ...envValues.flatMap((v) => secretNamesIn(v)),
      ]),
    ];

    // Which of those still need approval, in the order they appear.
    const pending = names.filter((n) => !this.approvedSecrets.has(n));

    if (pending.length) {
      // Name the environment variables too: "run gh pr create" reads very
      // differently from "run gh pr create with GH_TOKEN set".
      const envNames =
        args?.env && typeof args.env === "object" ? Object.keys(args.env) : [];
      const summary =
        `Use credential${pending.length > 1 ? "s" : ""} ${pending.join(", ")} to run:\n` +
        `  ${argv.join(" ") || "(no command)"}` +
        (envNames.length ? `\n  (sets ${envNames.join(", ")} in its environment)` : "");

      if (!this.confirm) {
        return {
          ok: false,
          output:
            `use_secret: needs approval for ${pending.join(", ")}, but this session ` +
            `cannot ask the user. Refused.`,
        };
      }

      const answer = await this.confirm(summary, pending);
      if (answer === "no") {
        return {
          ok: false,
          output:
            `use_secret: the user declined to approve ${pending.join(", ")}. ` +
            `Do not try again in this turn; ask them what they would like instead.`,
        };
      }
      for (const n of pending) this.approvedSecrets.add(n);
    }

    const result = await runTool(name, args);
    return { ...result, output: redact(result.output) };
  }

  /**
   * Ask the user before spending a credential.
   *
   * Injected by the caller (see `Session.run`) because `Agent` has no terminal.
   * Resolving `"no"` is a refusal and is never treated as an error.
   */
  private confirm:
    | ((summary: string, secrets: string[]) => Promise<"yes" | "no" | "always">)
    | null = null;

  /**
   * Performs the handover: suspend the UI, run `argv` on the terminal, restore.
   *
   * Installed by the caller for the same reason as `confirm` -- `Agent` has no
   * terminal. Resolves with the tool result, which carries the exit status and
   * no output: an interactive child writes straight to the screen, so anything
   * it printed is unscannable and a login prints things that must not be kept.
   */
  private handOver:
    | ((argv: string[]) => Promise<ToolResult>)
    | null = null;

  setHandOver(fn: ((argv: string[]) => Promise<ToolResult>) | null): void {
    this.handOver = fn;
  }

  /** Install the approval prompt. */
  setConfirm(
    fn: ((summary: string, secrets: string[]) => Promise<"yes" | "no" | "always">) | null
  ): void {
    this.confirm = fn;
  }

  /** Forget every approval. For tests. */
  clearApprovals(): void {
    this.approvedSecrets.clear();
  }

  /**
   * Open a new session, after the user agrees to it.
   *
   * The `App` owns sessions and the agent does not, so this method only decides
   * and reports: it returns `newSession` in the result, and the app turns that
   * into a session once the turn is over (see `App.afterTurn`). Keeping the
   * creation out of here is what lets `Agent` stay testable with no terminal.
   *
   * The prompt reuses the `use_secret` confirmation callback rather than adding
   * a second approval mechanism. It shows the title and the *length* of the
   * handover, not the handover itself: the text is about to be placed in front
   * of the user anyway, and a wall of prose in a yes/no box buries the question.
   */
  private async openNewSession(args: any): Promise<ToolResult> {
    // One session per conversation. The user is moved to a fresh session the
    // moment this is honoured, so a second request can only ever arrive from an
    // agent that has not noticed it already moved -- and acting on it would
    // switch the user out of *that* session too, again and again. The tool is
    // for handing work off, once; anything else is a loop, not a request.
    if (this.openedSession) {
      return {
        ok: false,
        output:
          "new_session: a session has already been opened from this one. Do not " +
          "open another; the user is in the new session now. Continue there.",
      };
    }
    const title =
      typeof args?.title === "string" && args.title.trim()
        ? args.title.trim().slice(0, 200)
        : undefined;
    const preamble =
      typeof args?.preamble === "string" && args.preamble.trim()
        ? args.preamble
        : undefined;

    if (!this.confirm) {
      return {
        ok: false,
        output:
          "new_session: this session cannot ask the user, so no session was " +
          "opened. Ask them to press Ctrl+T.",
      };
    }

    const summary = [
      title ? `Open a new session named "${title}"?` : "Open a new session?",
      preamble
        ? `  The new session's input will hold a ${preamble.length}-character ` +
          "handover, unsent, for you to review.\n" +
          "  You will move to the new session; this transcript stays in the list."
        : "  An empty session will be opened; this transcript stays in the list.",
    ].join("\n");

    const answer = await this.confirm(summary, []);
    if (answer === "no") {
      return {
        ok: false,
        output:
          "new_session: the user declined. Do not ask again in this turn; " +
          "continue in this session, or ask what they would like instead.",
      };
    }

    // Spend the request before reporting it: anything else this turn does must
    // not open a second session.
    this.openedSession = true;

    return {
      ok: true,
      output:
        `new_session: opening a session${title ? ` named "${title}"` : ""}` +
        (preamble ? " with the handover in its input." : "."),
      newSession: { title, preamble },
    };
  }


  /**
   * Collect credentials the task needs but the vault does not have.
   *
   * The values are typed by the user at a hidden prompt and go straight to
   * `setSecret`; they are never returned to the model, never put in a tool
   * result, and never in the transcript. What comes back is only which names
   * were saved, which is what the model needs to retry its `use_secret` call.
   *
   * Refuses to overwrite an existing secret: a model that asks again (or a
   * re-run of the same task) must not silently replace a working credential.
   * The user can still change one deliberately with /secret add --force.
   */
  private async requestSecrets(args: any): Promise<ToolResult> {
    const items: Array<{ name: string; label: string; hidden: boolean }> = Array.isArray(
      args?.secrets
    )
      ? args.secrets
          .filter((x: any) => x && typeof x.name === "string")
          .map((x: any) => ({
            name: String(x.name),
            label: String(x.label ?? x.name),
            hidden: x.hidden !== false,
          }))
      : [];

    if (!items.length) {
      return { ok: false, output: "request_secret: `secrets` must be a non-empty array" };
    }
    const invalid = items.filter((i) => !isValidName(normaliseName(i.name)));
    if (invalid.length) {
      return {
        ok: false,
        output:
          `request_secret: invalid name(s): ${invalid.map((i) => i.name).join(", ")}. ` +
          `Use lowercase letters, digits, . _ -`,
      };
    }
    if (!this.askSecret) {
      return {
        ok: false,
        output:
          "request_secret: this session cannot prompt the user, so the credential " +
          "could not be collected. Ask them to run /secret add <name>.",
      };
    }

    const saved: string[] = [];
    const kept: string[] = [];
    const cancelled: string[] = [];

    for (const item of items) {
      const n = normaliseName(item.name);
      if (hasSecret(n)) {
        kept.push(n);
        continue;
      }
      const value = await this.askSecret(n, item.label, item.hidden);
      if (value === null) {
        cancelled.push(n);
        continue;
      }
      // Tracked before storage so the value is masked even if the write fails.
      trackSecret(value);
      if (setSecret(n, value)) saved.push(n);
    }

    const parts: string[] = [];
    if (saved.length) parts.push(`saved: ${saved.join(", ")}`);
    if (kept.length) parts.push(`already stored (left unchanged): ${kept.join(", ")}`);
    if (cancelled.length) parts.push(`cancelled by the user: ${cancelled.join(", ")}`);

    const ok = cancelled.length === 0;
    return {
      ok,
      output:
        `request_secret: ${parts.join("; ")}. ` +
        (ok
          ? "The value(s) went straight into the vault and were not shown to you. " +
            "Retry with identical placeholder names."
          : parts.join("") === ""
            ? ""
            : "Do not ask again for a cancelled credential; ask the user what they would like instead."),
    };
  }

  /**
   * Ask the user to type a credential, injected by the UI.
   *
   * Resolves to the value, or null if the user cancelled. The value is used
   * immediately and never stored on the agent, so it cannot leak through agent
   * state.
   */
  private askSecret:
    | ((name: string, label: string, hidden: boolean) => Promise<string | null>)
    | null = null;

  /** Install the secret-collection prompt. */
  setAskSecret(
    fn: ((name: string, label: string, hidden: boolean) => Promise<string | null>) | null
  ): void {
    this.askSecret = fn;
  }

  private needsVision(): boolean {
    return this.messages.some((m) => hasImagePart((m as any).content));
  }

  /**
   * Models chosen for this session from the `/model` picker, overriding config.
   *
   * Held per `Agent` -- that is, per `Session` -- because `coda` runs many
   * sessions at once. A global switch would silently reroute a session the user
   * is not looking at, possibly mid-turn. Null means "use the config value",
   * which is also what `/model`'s "reset to config" leaves behind.
   *
   * The text and image choices are independent. They are not paired: the image
   * route is chosen by `needsVision()`, not by which text model is selected, so
   * tying one to the other would claim a relationship the routing does not have.
   */
  private modelOverride: string | null = null;
  private visionOverride: string | null = null;

  /** True if any message in the history carries an image. */
  hasImages(): boolean {
    return this.needsVision();
  }

  /**
   * The model and endpoint the next request will use, and why.
   *
   * Exposed so `/model` can state the routing decision rather than repeat the
   * configured names: when the history holds an image the vision model is used
   * whatever the text selection says, and a display that hid that would be
   * lying about which model answers.
   */
  currentRoute(): {
    model: string;
    visionModel: string;
    usingVision: boolean;
    textModel: string;
    textOverride: string | null;
    visionOverride: string | null;
    /** Selected alternative endpoint, or null for the `CODA_*` one. */
    endpoint: string | null;
    /** True when `endpoint` names one that is no longer configured. */
    endpointMissing: boolean;
  } {
    const usingVision = this.needsVision();
    return {
      model: usingVision ? this.visionModelName() : this.textModelName(),
      visionModel: this.visionModelName(),
      usingVision,
      textModel: this.textModelName(),
      textOverride: this.modelOverride,
      visionOverride: this.visionOverride,
      endpoint: this.endpointName,
      endpointMissing: this.endpointMissing(),
    };
  }

  private textModelName(): string {
    return this.modelOverride ?? this.activeEndpoint()?.model ?? this.config.model;
  }

  private visionModelName(): string {
    return this.visionOverride ?? this.config.visionModel;
  }

  /**
   * The alternative endpoint this session uses, or undefined for `CODA_*`.
   *
   * Resolved by name against config each time rather than held as an object, so
   * a name that no longer exists in `endpoints.json` degrades to the default
   * endpoint instead of pinning a stale copy in memory.
   */
  private activeEndpoint(): Endpoint | undefined {
    if (!this.endpointName) return undefined;
    return (this.config.endpoints ?? []).find((e) => e.name === this.endpointName);
  }

  /**
   * True when `endpointName` was requested but is not in config.
   *
   * The app reports this on load: silently continuing on `CODA_*` would let a
   * reopened session talk to a different service than the one it was written
   * against, which is the sort of thing the user must be told about rather than
   * left to notice.
   */
  endpointMissing(): boolean {
    return this.endpointName !== null && !this.activeEndpoint();
  }

  /**
   * The client for an alternative endpoint, reading its key from the vault.
   *
   * Throws when the named vault entry is absent: sending the request with an
   * empty key would fail at the provider with a message that says nothing about
   * the real problem. The message names the *vault entry*, never a value.
   */
  private endpointClient(endpoint: Endpoint): OpenAI {
    const cached = this.endpointClients.get(endpoint.name);
    if (cached) return cached;
    const key = endpoint.apiKey ? getSecret(endpoint.apiKey) : "";
    if (endpoint.apiKey && key === null) {
      throw new Error(
        `endpoint "${endpoint.name}" needs vault entry "${endpoint.apiKey}", ` +
          `which is not stored. Add it with /secret set ${endpoint.apiKey}`
      );
    }
    const client = new OpenAI({
      apiKey: key ?? "",
      baseURL: endpoint.baseURL,
      fetch: recordingFetch(),
    });
    this.endpointClients.set(endpoint.name, client);
    return client;
  }

  /** Choose this session's models. Null restores the configured value. */
  setModels(text: string | null, vision: string | null): void {
    this.modelOverride = text;
    this.visionOverride = vision;
  }

  /**
   * Choose this session's text endpoint. Null means the `CODA_*` endpoint.
   *
   * The model override is deliberately *not* cleared here: an endpoint and a
   * model are chosen together by the picker, and clearing one would silently
   * undo the other's selection. `setModels` is what the caller then uses.
   */
  setEndpoint(name: string | null): void {
    this.endpointName = name;
  }

  /**
   * The client and model to use for the next request.
   *
   * An image in the history forces the vision route, which is a *different
   * service* from the text endpoint. When this session is pinned to an
   * alternative endpoint, that would silently send the conversation -- and its
   * images -- to whichever service `CODA_VISION_*` names, with that service's
   * key, while the picker showed a different provider. Refusing is the only
   * honest option until vision is configurable per endpoint: the alternative is
   * a request nobody intended, against a bill and a privacy boundary nobody
   * agreed to.
   */
  private route(): { client: OpenAI; model: string } {
    if (this.needsVision()) {
      const endpoint = this.activeEndpoint();
      if (endpoint) {
        throw new Error(
          `this session is on the "${endpoint.name}" endpoint, but its history contains an ` +
            `image, and images are only served by the default endpoint ` +
            `(${this.visionModelName().replace(/^models\//, "")}). Switch this session to the default ` +
            `endpoint with /model, or start a session without images, to continue.`
        );
      }
      return { client: this.visionClient, model: this.visionModelName() };
    }
    return this.textRoute();
  }

  /**
   * The client and model for a text request.
   *
   * Every text request goes through here -- the main turn and the compaction
   * summariser alike -- so a session pinned to an alternative endpoint cannot
   * leak a summarise call onto the default one.
   */
  private textRoute(): { client: OpenAI; model: string } {
    const endpoint = this.activeEndpoint();
    if (!endpoint) return { client: this.client, model: this.textModelName() };
    return { client: this.endpointClient(endpoint), model: this.textModelName() };
  }

  /**
   * Summarise the older part of a history that is about to be compacted.
   *
   * Deliberately non-streaming: the caller needs the whole string before it can
   * splice it in, and the reply is not user-visible work in progress. Uses the
   * plain (non-vision) route -- summarising text needs no image support, and
   * routing images through here would send them to the vision model for no
   * reason.
   */
  private async summarise(older: ChatCompletionMessageParam[]): Promise<string> {
    const transcript = older
      .map((m) => {
        const any = m as any;
        const body =
          typeof any.content === "string"
            ? any.content
            : any.content
              ? JSON.stringify(any.content)
              : "";
        const calls = any.tool_calls
          ? ` [called ${any.tool_calls.map((c: any) => c.function?.name).join(", ")}]`
          : "";
        return `${m.role}${calls}: ${body}`;
      })
      .join("\n\n");

    const summariser = this.textRoute();
    const res = await summariser.client.chat.completions.create({
      model: summariser.model,
      messages: [
        {
          role: "system",
          content:
            "Summarise a coding session transcript so work can continue without " +
            "it. Preserve: files read or changed and why, decisions made and their " +
            "reasons, commands run and their outcomes, and anything still " +
            "outstanding. Drop pleasantries and superseded detail. Be dense and " +
            "concrete; under 400 words.",
        },
        { role: "user", content: transcript },
      ],
    });
    return res.choices[0]?.message?.content ?? "";
  }

  /**
   * Send user input and stream the model's response through `emit`.
   * Resolves once the model has finished (no more tool calls).
   */
  async send(
    userInput: string,
    emit: (ev: AgentEvent) => void,
    images: AttachedImage[] = []
  ): Promise<{ newSession?: { title?: string; preamble?: string } }> {
    // Where the turn's own messages begin. If the provider refuses the request
    // outright, everything from here on is rolled back: a turn that never ran
    // must not leave a user message in the history, or every retry appends
    // another one to a conversation the provider keeps rejecting.
    const turnStart = this.messages.length;

    if (images.length) {
      // Image parts are only accepted in `user` messages; tool results cannot
      // carry them. Annotate each part with its path so the session store can
      // swap the pixels for a placeholder and re-read them on reload.
      const parts: any[] = [{ type: "text", text: userInput }];
      const imgParts = await imageParts(images);
      for (let i = 0; i < imgParts.length; i++) {
        parts.push({ ...imgParts[i], image_path: images[i].path });
      }
      this.messages.push({ role: "user", content: parts });
    } else {
      this.messages.push({ role: "user", content: userInput });
    }

    let interruptions = 0;

    try {
      // Loop until the model stops requesting tools.
      while (true) {
        // Fold in anything typed while the previous request was in flight, so a
        // mid-turn steer lands alongside the tool results rather than after the
        // turn ends.
        for (const text of this.flushSteers()) emit({ type: "steer", text });

        // Compaction runs here, at the top of the loop, so it happens once per
        // crossing rather than on every round trip. It only triggers once
        // history passes the threshold, so most turns pay nothing.
        if (this.config.compact) {
          const before = this.messages.length;
          this.messages = await compactHistory(this.messages, (older) =>
            this.summarise(older)
          );
          if (this.messages.length < before) {
            emit({
              type: "text",
              text: `\n[compacted ${before - this.messages.length} earlier messages into a summary]\n`,
            });
          }
        }

        const { client, model } = this.route();
        const stream = await this.createWithRetry(client, model, emit);

        let content = "";
        const toolCalls: ChatCompletionMessageToolCall[] = [];

        // A transport failure part-way through the stream. `terminated` --
        // undici's message for a socket closed under it -- carries no HTTP
        // status, so `createWithRetry` cannot help: it only retries failures of
        // the initial request. And by the time chunks have arrived the reply is
        // already partly on the user's screen, so re-sending the request would
        // show that text a second time.
        //
        // So keep what arrived and ask for the rest: the partial text is
        // committed below like any other content, and the continuation builds
        // on it instead of repeating it.
        let interrupted = false;
        // The last usage block the provider sends. Gemini sends one twice, so
        // this is assigned rather than kept-first.
        let usage: TurnUsage | undefined;
        try {
          for await (const chunk of stream) {
            // Usage arrives on a final chunk with an empty `choices` array, so
            // it has to be read before the delta guard below drops the chunk.
            const reported = (chunk as any).usage;
            if (reported && typeof reported === "object") {
              usage = normaliseUsage(reported, (chunk as any).model ?? model);
            }
            const delta = chunk.choices[0]?.delta;
            if (!delta) continue;
            if (delta.content) {
              content += delta.content;
              emit({ type: "text", text: delta.content });
            }
            if (delta.tool_calls) {
              for (const tc of delta.tool_calls) {
                const idx = tc.index ?? 0;
                if (!toolCalls[idx]) {
                  toolCalls[idx] = {
                    id: tc.id ?? "",
                    type: "function",
                    function: { name: "", arguments: "" },
                  };
                }
                if (tc.id) toolCalls[idx].id = tc.id;
                // Providers may attach opaque data to a tool call that must be
                // echoed back on the next request. Gemini returns a
                // `thought_signature` here and rejects the following turn without
                // it ("Function call is missing a thought_signature"). Preserve
                // whatever the provider sent rather than rebuilding the call from
                // only id/name/arguments.
                const extra = (tc as any).extra_content;
                if (extra) (toolCalls[idx] as any).extra_content = extra;
                if (tc.function?.name) toolCalls[idx].function.name += tc.function.name;
                if (tc.function?.arguments)
                  toolCalls[idx].function.arguments += tc.function.arguments;
              }
            }
          }
        } catch (err) {
          // Anything that is not a normal end of stream happened mid-reply.
          // Rethrow if nothing arrived: with no partial text there is nothing
          // to build on, and a clean retry of the whole request is both safe
          // and simpler.
          if (!content && !toolCalls.some(Boolean)) throw err;
          interrupted = true;
          emit({
            type: "text",
            text: `\n[connection dropped mid-reply; asking ${this.route().model} to continue]\n`,
          });
        }

        // The reply was cut short, so the turn is not finished. Commit the text
        // that did arrive and go round again: the model sees its own partial
        // answer in the history and continues from there rather than repeating
        // it. Any tool call captured so far is dropped -- the connection died
        // mid-stream, so its arguments are very likely half-written, and a
        // truncated call in the history breaks every later request (see below).
        //
        // Bounded, so a connection that dies repeatedly fails the turn instead
        // of looping forever.
        if (interrupted) {
          if (++interruptions > MAX_INTERRUPTIONS) {
            throw new Error(
              `connection dropped ${interruptions} times mid-reply; giving up on this turn`
            );
          }
          if (content) this.messages.push({ role: "assistant", content });
          continue;
        }

        // Never commit a call whose arguments were cut off. Providers validate
        // every tool call in the history on each request, so one truncated
        // `arguments` string makes every later send fail with a bare "400
        // invalid argument" -- the session can never be used again. Drop the
        // damaged call and keep whatever else the turn produced.
        const goodCalls = toolCalls.filter((c) =>
          isValidJson(c.function?.arguments)
        );
        if (goodCalls.length !== toolCalls.length) {
          const lost = toolCalls.length - goodCalls.length;
          emit({
            type: "text",
            text: `\n[dropped ${lost} truncated tool call${lost === 1 ? "" : "s"} at the output-token cap]\n`,
          });
          toolCalls.length = 0;
          toolCalls.push(...goodCalls);
        }

        // An assistant turn with no text and no tool calls carries nothing. It
        // is what is left after the output-token cap cuts a reply off before
        // any text arrived: `content` is empty and the only tool call was
        // dropped above as truncated. Committing it makes every later request
        // fail with "400 Invalid assistant message: content, tool_calls or
        // reasoning_content must be set", which strands the session
        // permanently -- the fault is in the history and is re-sent every time.
        //
        // So do not commit it. Nothing else can be produced by an empty reply,
        // so the turn ends here; the caller sees the `done` event rather than
        // an error, and the history holds no message the provider will reject.
        const assistantMsg: ChatCompletionMessageParam = {
          role: "assistant",
          content: content || null,
          ...(toolCalls.length ? { tool_calls: toolCalls } : {}),
        };
        const hasContent =
          typeof content === "string" && content.trim() !== "";
        if (toolCalls.length || hasContent) this.messages.push(assistantMsg);

        // Report this response's cost before the turn ends. A provider that
        // sent no usage is recorded as `unknown` rather than omitted, so a
        // session's totals can say "not reported" instead of quietly reading
        // as free.
        emit({ type: "usage", usage: usage ?? { unknown: true, ...(model ? { model } : {}) } });

        if (!toolCalls.length) {
          emit({ type: "done" });
          return {};
        }

        // Run the tools. Independent read-only calls (see `parallelBatch`) are
        // started together and awaited together, which is where the speed-up
        // comes from -- the model will happily ask for six `read_file`s and six
        // serial reads are six round-trips of waiting. Everything the caller sees
        // is still emitted in request order, so the transcript is deterministic
        // regardless of which call finishes first.
        const parsed = toolCalls.map((call) => {
          let args: any = {};
          try {
            args = call.function.arguments ? JSON.parse(call.function.arguments) : {};
          } catch {
            args = {};
          }
          return {
            id: call.id,
            name: call.function.name,
            args,
          };
        });

        const results = await runToolCalls(
          parsed,
          emit,
          (name, args) => this.runOneTool(name, args, emit),
          this.config.parallelTools !== false,
          (running) => {
            if (running !== this.runningTools) this.toolSeq++;
            if (running > 0 && this.runningTools === 0) this.toolPeak = 0;
            this.runningTools = running;
            this.toolPeak = Math.max(this.toolPeak, running);
          }
        );
        // Every result is committed before anything else happens. A turn that
        // asked for four tools and got four results back must leave four `tool`
        // messages in the history: an `assistant` turn with unanswered tool
        // calls is rejected by every provider, which strands the session.
        //
        // The user approved a new session. Nothing more will ever be done in
        // *this* one -- the app is about to switch away from it -- so the turn
        // ends here and the request is returned to the caller. Continuing to
        // ask the model for more tool calls would spend tokens on a
        // conversation nobody is looking at.
        //
        // Note the return happens *after* the loop, not inside it. Returning
        // from the middle left the remaining results unwritten, so the turn
        // ended on a dangling `tool` message -- the exact shape that breaks
        // the following request. Only the first approval is honoured; a model
        // that asks twice still opens one session.
        let openedNewSession: { title?: string; preamble?: string } | undefined;
        for (const { id, output, newSession } of results) {
          this.messages.push({ role: "tool", tool_call_id: id, content: output });
          if (newSession && !openedNewSession) openedNewSession = newSession;
        }
        if (openedNewSession) return { newSession: openedNewSession };

        // Fall through to the top of the loop so the model continues from its
        // tool results. Returning here instead would end the turn after every
        // single tool call -- the agent would run one command, stop, and go
        // idle, and the user would have to prompt it again for each step.
      }
    } catch (err) {
      // The provider refused the request before any of it ran, so the turn
      // never happened. Drop everything it appended -- the user message and
      // any steer folded in while waiting -- and leave the history exactly as
      // it was, so a retry is a retry rather than another permanent message in
      // a conversation that keeps failing.
      //
      // Without this a session whose history the provider rejects grows by one
      // message per attempt, which both hides the real fault and makes the
      // file steadily further from a state that could ever be accepted.
      if (isRequestRejection(err)) {
        this.messages.length = turnStart;
      }
      throw err;
    } finally {
      // A turn is over however it ended -- finished, threw, or was abandoned
      // part-way through a tool batch -- so the live count must never stay
      // non-zero once `send` has returned.
      if (this.runningTools !== 0) this.toolSeq++;
      this.runningTools = 0;
      // The turn is answered, so any screenshot it carried has been seen. Done
      // in `finally` so a failed or abandoned turn does not leave the session
      // pinned to the vision model either.
      this.detachImages();
    }
  }

  /**
   * Start a streaming completion, retrying transient upstream failures.
   *
   * Vision endpoints (notably Gemini's free tier) routinely return 503 "high
   * demand" or 429; without a retry an ordinary screenshot question fails and
   * looks like a bug in coda. Only the initial request is retried -- once the
   * stream has started, a mid-stream failure is surfaced rather than silently
   * re-run, which would duplicate partial output.
   */
  private async createWithRetry(
    client: OpenAI,
    model: string,
    emit: (ev: AgentEvent) => void
  ) {
    // Four tries, since a per-minute window needs the waits below to add up to
    // something. Still bounded: a turn must not hang on a stuck provider.
    const attempts = 4;
    for (let attempt = 1; ; attempt++) {
      try {
        return await client.chat.completions.create({
          model,
          messages: trimHistory(this.messages),
          tools: toolDefinitions,
          stream: true,
          // Ask the provider to close the stream with a usage block. Without
          // this the numbers are simply never sent, which is why sessions had
          // none to record. Providers that ignore the option are handled by
          // `TurnUsage.unknown` rather than being estimated.
          stream_options: { include_usage: true },
        });
      } catch (err: any) {
        const status = err?.status ?? err?.response?.status;
        const transient = status === 503 || status === 429 || status === 500;
        if (!transient || attempt >= attempts) {
          // A refusal here happened before the first chunk, so no part of the
          // turn ran. Tag it so the caller can drop the user message instead of
          // persisting it -- appending to a history the provider has already
          // rejected is what made a damaged session grow on every retry.
          if (!transient && typeof status === "number" && status >= 400 && status < 500) {
            throw new RequestRejectedError(
              status,
              String(err?.message ?? err),
              isMalformedHistoryError(err)
            );
          }
          // Out of retries on a transient failure: say what it was. A bare 429
          // reads as a billing problem and sends people to check their balance,
          // when the provider almost always said "per-minute rate limit, retry
          // in 30s" in its own message.
          if (transient) {
            const why = explainRejection(err);
            const wrapped = new Error(
              `${model} failed after ${attempts} attempts.\n  ${why}`,
              { cause: err }
            ) as any;
            wrapped.status = status;
            throw wrapped;
          }
          throw err;
        }
        // Prefer the provider's own guidance. The old backoff was 0.5s then
        // 1s, which cannot outlast the per-minute quota window a 429 usually
        // means -- so the retries were decorative and the user got a raw 429.
        const hint = retryHintMs(err);
        const backoff = [1_000, 4_000, 10_000][attempt - 1] ?? 10_000;
        const waitMs = Math.min(hint ?? backoff, MAX_RETRY_WAIT_MS);
        emit({
          type: "text",
          text:
            `\n[${model} returned ${status}, retrying in ${Math.round(waitMs / 1000)}s ` +
            `(${attempt}/${attempts})]\n`,
        });
        await new Promise((r) => setTimeout(r, waitMs));
      }
    }
  }
}
