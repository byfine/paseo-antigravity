import type { AcpStreamMessage } from "@getpaseo/plugin/server/acp";
import type { ProviderInput } from "@getpaseo/plugin/server/provider";

type PromptInput = Extract<ProviderInput, { type: "session.prompt" }>["prompt"]["input"];
type Id = string | number;

const REVIEW_LINE_MARKERS = { add: "+", remove: "-", context: " " } as const;

function formatAttachmentHeader(
  label: string,
  number: number,
  title: string,
  url: string,
  extras: Array<string | undefined>,
  body?: string | null,
): string {
  const lines = [`${label} #${number}: ${title}`, url];
  for (const extra of extras) {
    if (extra) lines.push(extra);
  }
  if (body) lines.push("", body);
  return lines.join("\n");
}

function renderSteerBlock(
  part: Extract<PromptInput, { type: "message" }>["content"][number],
  sessionCapabilities: readonly string[],
): Record<string, unknown> | undefined {
  switch (part.type) {
    case "text":
      return { type: "text", text: part.text };
    case "image":
      if (!sessionCapabilities.includes("prompt.image")) return undefined;
      return { type: "image", data: part.data, mimeType: part.mimeType };
    case "uploaded_file":
      return {
        type: "text",
        text: [
          `Uploaded file: ${part.fileName}`,
          `Path: ${part.path}`,
          `MIME: ${part.mimeType}`,
          `Size: ${part.size} bytes`,
        ].join("\n"),
      };
    case "forge_change_request":
      return {
        type: "text",
        text: formatAttachmentHeader(
          `${part.forge ?? "github"} PR`,
          part.number,
          part.title,
          part.url,
          [
            part.projectPath ? `Project: ${part.projectPath}` : undefined,
            part.baseRefName ? `Base: ${part.baseRefName}` : undefined,
            part.headRefName ? `Head: ${part.headRefName}` : undefined,
          ],
          part.body,
        ),
      };
    case "github_pr":
      return {
        type: "text",
        text: formatAttachmentHeader(
          "github PR",
          part.number,
          part.title,
          part.url,
          [
            part.baseRefName ? `Base: ${part.baseRefName}` : undefined,
            part.headRefName ? `Head: ${part.headRefName}` : undefined,
          ],
          part.body,
        ),
      };
    case "forge_issue":
      return {
        type: "text",
        text: formatAttachmentHeader(
          `${part.forge ?? "github"} Issue`,
          part.number,
          part.title,
          part.url,
          [part.projectPath ? `Project: ${part.projectPath}` : undefined],
          part.body,
        ),
      };
    case "github_issue":
      return {
        type: "text",
        text: formatAttachmentHeader("github Issue", part.number, part.title, part.url, [], part.body),
      };
    case "review": {
      const lines = [`Paseo review attachment (${part.mode})`, `CWD: ${part.cwd}`];
      if (part.baseRef) lines.push(`Base: ${part.baseRef}`);
      part.comments.forEach((comment, index) => {
        lines.push(
          "",
          `Comment ${index + 1}: ${comment.filePath}:${comment.side}:${comment.lineNumber}`,
          comment.body,
          comment.context.hunkHeader,
        );
        const target = comment.context.targetLine;
        for (const line of comment.context.lines) {
          const isTarget =
            line.oldLineNumber === target.oldLineNumber &&
            line.newLineNumber === target.newLineNumber &&
            line.type === target.type &&
            line.content === target.content;
          const prefix = isTarget ? "> " : "  ";
          const oldLn = (line.oldLineNumber?.toString() ?? "-").padStart(2);
          const newLn = (line.newLineNumber?.toString() ?? "-").padStart(2);
          lines.push(`${prefix}${oldLn} ${newLn} ${REVIEW_LINE_MARKERS[line.type]}${line.content}`);
        }
      });
      return { type: "text", text: lines.join("\n") };
    }
    default:
      return undefined;
  }
}

export function toWireSteerBlocks(
  input: PromptInput,
  sessionCapabilities: readonly string[],
): Array<Record<string, unknown>> | undefined {
  if (input.type === "command") {
    if (!sessionCapabilities.includes("prompt.command")) return undefined;
    const suffix = input.arguments ? ` ${input.arguments}` : "";
    return [{ type: "text", text: `/${input.name}${suffix}` }];
  }
  if (input.type !== "message" || !sessionCapabilities.includes("prompt.message") ||
      input.content.length === 0) return undefined;
  const blocks: Array<Record<string, unknown>> = [];
  for (const part of input.content) {
    const block = renderSteerBlock(part, sessionCapabilities);
    if (!block) return undefined;
    blocks.push(block);
  }
  return blocks;
}

export type WireSteerResult =
  | { ok: true; wireId: string }
  | { ok: false; error: string };

export interface WireSteerInbound {
  swallow: boolean;
  coreFrame?: AcpStreamMessage;
  watchFrame?: AcpStreamMessage;
  synthetic?: AcpStreamMessage[];
  followUp?: WireSteerInbound;
  retain?: { sessionId: string; predecessorId: Id; wireId: string };
}

interface PendingSteer {
  wireId: string;
  sessionId: string;
  predecessorId: Id;
  startedAt: number;
  timeoutMs: number;
  earlySteerFrame?: AcpStreamMessage;
  // Receipt expiry does not decide which RPC still owns the SDK turn.
  resolve?: (result: WireSteerResult) => void;
  stopping?: boolean;
  draining?: boolean;
}

export const DEFAULT_STEER_TIMEOUT_MS = 5_000;

const record = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

const hasError = (message: Record<string, unknown>) =>
  "error" in message && message.error !== undefined;

function safeSteerError(error: unknown): string {
  const code = record(error).code;
  return typeof code === "number" && Number.isFinite(code)
    ? `Steer prompt rejected (code ${code}).`
    : "Steer prompt rejected.";
}

function syntheticUserBoundary(sessionId: string): AcpStreamMessage {
  return {
    jsonrpc: "2.0",
    method: "session/update",
    params: {
      sessionId,
      update: {
        sessionUpdate: "user_message_chunk",
        content: { type: "text", text: "" },
      },
    },
  } as AcpStreamMessage;
}

/**
 * Coordinates native wire steering for `agy acp` 1.6.1 where a second
 * `session/prompt` on the same session resolves the predecessor prompt with
 * `end_turn` and transfers live stream ownership to the new prompt.
 *
 * The core SDK only ever sees its original `corePromptId`; predecessor steer
 * handoffs are swallowed and the final active owner's response is rewritten
 * back to `corePromptId`.
 */
export class WireSteer {
  private sessionId?: string;
  private corePromptId?: Id;
  private ownerWireId?: Id;
  private seq = 0;
  private pending?: PendingSteer;

  constructor(private readonly handoff: (session: string, from: Id, to: Id, now: number) => boolean) {}

  get coreId() { return this.corePromptId; }

  get draining() { return !!this.pending?.draining; }

  get trackingSteer() {
    return !!this.pending || this.ownerWireId !== this.corePromptId;
  }

  resume(rebase: (at: number) => number) {
    if (this.pending) this.pending.startedAt = rebase(this.pending.startedAt);
  }

  /** Driven by the transport's sleep-aware watchdog, not a separate wall timer. */
  check(now: number): string | undefined {
    const pending = this.pending;
    if (!pending || pending.stopping) return;
    if (pending.resolve) {
      if (now - pending.startedAt >= pending.timeoutMs) {
        this.failReceipt(pending, "Steer prompt timed out.");
        pending.startedAt = now;
      }
    } else if (now - pending.startedAt >= DEFAULT_STEER_TIMEOUT_MS) {
      return "Antigravity could not confirm steer ownership; closed the session without resending.";
    }
  }

  canSteer(nativeSessionId: string, activePromptId: Id | undefined): boolean {
    if (this.pending) return false;
    if (activePromptId === undefined) return false;
    if (this.sessionId !== nativeSessionId) return false;
    if (this.corePromptId === undefined || this.ownerWireId === undefined) return false;
    return this.ownerWireId === activePromptId;
  }

  hasPendingSteer(nativeSessionId: string): boolean {
    return this.pending?.sessionId === nativeSessionId;
  }

  observeOutbound(frame: AcpStreamMessage): string | undefined {
    const m = record(frame);
    const id = typeof m.id === "string" || typeof m.id === "number" ? m.id : undefined;
    const sid = typeof record(m.params).sessionId === "string"
      ? (record(m.params).sessionId as string)
      : undefined;
    if (m.method === "session/cancel" && sid) {
      if (this.pending?.sessionId === sid) {
        this.pending.stopping = true; // Watch owns the original cancel deadline.
        this.failReceipt(this.pending, "Session was cancelled during steer.");
      }
      return;
    }
    if (m.method === "session/load" && sid) {
      if (this.trackingSteer && (this.sessionId === sid || this.draining))
        return "Session reloaded during steer.";
      if (this.sessionId === sid) this.clearActive();
      return;
    }
    if (m.method === "session/prompt" && sid && id !== undefined) {
      if (this.trackingSteer) return "Superseded by another prompt during steer.";
      this.sessionId = sid;
      this.corePromptId = id;
      this.ownerWireId = id;
    }
  }

  begin(
    nativeSessionId: string,
    prompt: readonly Record<string, unknown>[],
    timeoutMs: number = DEFAULT_STEER_TIMEOUT_MS,
  ):
    | { ok: true; wireId: string; frame: AcpStreamMessage; promise: Promise<WireSteerResult> }
    | { ok: false; error: string } {
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0)
      return { ok: false, error: "Invalid steer timeout." };
    if (this.pending || !this.sessionId || this.sessionId !== nativeSessionId ||
        this.ownerWireId === undefined || this.corePromptId === undefined)
      return { ok: false, error: "Wire steer is not available for this turn." };
    const wireId = `agy-steer:${++this.seq}`;
    const predecessorId = this.ownerWireId;
    let resolve!: (result: WireSteerResult) => void;
    const promise = new Promise<WireSteerResult>((r) => {
      resolve = r;
    });
    const pending: PendingSteer = {
      wireId,
      sessionId: nativeSessionId,
      predecessorId,
      startedAt: Date.now(),
      timeoutMs,
      resolve,
    };
    this.pending = pending;
    const frame = {
      jsonrpc: "2.0",
      id: wireId,
      method: "session/prompt",
      params: { sessionId: nativeSessionId, prompt },
    } as AcpStreamMessage;
    return { ok: true, wireId, frame, promise };
  }

  inbound(frame: AcpStreamMessage, now = Date.now()): WireSteerInbound {
    const m = record(frame);
    if (typeof m.method === "string")
      return { swallow: false, watchFrame: frame, coreFrame: frame };
    const id = typeof m.id === "string" || typeof m.id === "number" ? m.id : undefined;
    if (id === undefined)
      return { swallow: false, watchFrame: frame, coreFrame: frame };

    const pending = this.pending;
    if (pending) {
      if (id === pending.wireId) {
        if (!hasError(m) && typeof record(m.result).stopReason !== "string") return { swallow: true };
        if (pending.draining) {
          this.pending = undefined;
          return { swallow: true, watchFrame: frame };
        }
        if (hasError(m)) {
          this.pending = undefined;
          this.failReceipt(pending, safeSteerError(m.error));
          return { swallow: true };
        }
        // Out-of-order race: buffer until predecessor resolves so core never gets duplicates.
        pending.earlySteerFrame = frame;
        return { swallow: true };
      }
      if (!pending.draining && id === pending.predecessorId) {
        const stopReason = record(m.result).stopReason;
        if (!hasError(m) && stopReason === "end_turn") {
          if (!this.handoff(pending.sessionId, pending.predecessorId, pending.wireId, now))
            throw new Error("Antigravity lost steer ownership; closing the session without resending.");
          this.pending = undefined;
          this.ownerWireId = pending.wireId;
          const result: WireSteerInbound = {
            swallow: true,
            synthetic: [syntheticUserBoundary(pending.sessionId)],
          };
          pending.resolve?.({ ok: true, wireId: pending.wireId });
          if (pending.earlySteerFrame)
            result.followUp = this.settleOwner(pending.earlySteerFrame);
          return result;
        }
        const result = this.settleOwner(frame);
        if (pending.earlySteerFrame) {
          this.pending = undefined;
        } else {
          // Settle the SDK owner once, but keep the written RPC until its own
          // response. Never extend an existing reconciliation or Stop deadline.
          pending.draining = true;
          if (pending.resolve) pending.startedAt = now;
          const { sessionId, predecessorId, wireId } = pending;
          result.retain = { sessionId, predecessorId, wireId };
        }
        this.failReceipt(pending, stopReason === "cancelled"
          ? "Active prompt was cancelled during steer."
          : "Active prompt failed during steer.");
        return result;
      }
    }

    if (this.ownerWireId !== undefined && id === this.ownerWireId)
      return this.settleOwner(frame);
    return { swallow: false, watchFrame: frame, coreFrame: frame };
  }

  close(error = "Antigravity connection is closed."): void {
    if (this.pending) {
      this.failReceipt(this.pending, error);
      this.pending = undefined;
    }
    this.clearActive();
  }

  private settleOwner(frame: AcpStreamMessage): WireSteerInbound {
    const corePromptId = this.corePromptId!;
    const coreFrame = this.rewriteId(frame, corePromptId);
    this.clearActive();
    return { swallow: false, watchFrame: frame, coreFrame };
  }

  private rewriteId(frame: AcpStreamMessage, id: Id): AcpStreamMessage {
    const m = record(frame);
    if (m.id === id) return frame;
    if (hasError(m)) {
      // The SDK publishes RPC messages verbatim. Keep the numeric code, never
      // the CLI's text, data or other fields that may echo the prompt.
      const code = record(m.error).code;
      const safeCode = typeof code === "number" && Number.isFinite(code) ? code : -32603;
      return { jsonrpc: "2.0", id, error: {
        code: safeCode, message: `Steered prompt failed (code ${safeCode}).`,
      } } as AcpStreamMessage;
    }
    return { ...frame, id } as AcpStreamMessage;
  }

  private failReceipt(pending: PendingSteer, error: string): void {
    pending.resolve?.({ ok: false, error });
    pending.resolve = undefined;
  }

  private clearActive(): void {
    this.sessionId = undefined;
    this.corePromptId = undefined;
    this.ownerWireId = undefined;
  }
}
