import { open, stat } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import type {
  SwarmBoardPost,
  SwarmBoardSnapshot,
  SwarmMember,
  SwarmMemberPhase,
  SwarmPlan,
  SwarmSubagentSummary,
} from "../shared/swarm";
import {
  clippedText,
  decodeTranscriptArgs,
  defaultTranscriptPath,
  extractSystemMessageBody,
  genericToolStatus,
  IDLE_NOTICE_RE,
  isSafeSessionId,
  parseCreatedSubagent,
  parseInvokeSubagentInput,
  parseManagedSubagentsList,
  parseManageSubagentsInput,
  parseRawStep,
  parseRawToolCalls,
  parseSendMessageInput,
  SENDER_RE,
  stripTimestampHeaders,
  SUBAGENT_CREATED_MARKER,
  trimmedString,
  type JsonValue,
} from "./subagent-transcript";

export const MAX_BOARD_POSTS = 200;
const MAX_POST_TEXT_LENGTH = 4096;
const MAX_PROMPT_LENGTH = 1024;
const MAX_JSON_BYTES = 2 * 1024 * 1024;
const MAX_JSONL_BYTES = 16 * 1024 * 1024;
const READ_CHUNK_BYTES = 256 * 1024;
const MAX_LINE_BYTES = 8 * 1024 * 1024;

const swarmMetaSchema = z.object({
  version: z.number().optional(),
  backend: z.string().optional(),
  swarm_id: z.string().optional(),
  created_at: z.string().optional(),
});

const rawSwarmMemberSchema = z.object({
  conversation_id: z.string().min(1),
  role: z.string().optional(),
  desired_state: z.string().optional(),
  desired_model: z.string().optional(),
  applied_model: z.string().optional(),
  workspace_mode: z.string().optional(),
  workspace: z.string().optional(),
  phase: z.string().optional(),
  wake_mode: z.string().optional(),
  killed: z.boolean().optional(),
  last_read_seq: z.number().int().nonnegative().optional(),
  model: z.string().optional(),
});

const rawMembersFileSchema = z.object({
  title: z.string().optional(),
  members: z.record(z.string(), z.unknown()).optional(),
});

const rawPlanSchema = z.object({
  goal: z.object({ title: z.string(), line: z.string() }),
  tasks: z.record(z.string(), z.string()),
  threads: z.array(
    z.object({
      id: z.string(),
      title: z.string(),
      goal: z.string(),
      tasks: z.array(z.string()),
    }),
  ),
});

const rawBoardPostSchema = z.object({
  seq: z.number().int().nonnegative(),
  agent: z.string(),
  text: z.string(),
  time: z.string(),
  kind: z.string().optional(),
});

function swarmDir(appDataDir: string, nativeSessionId: string): string {
  return path.join(appDataDir, "brain", nativeSessionId, ".system_generated", "swarm");
}

function phaseFromWakeMode(rawWakeMode: string | undefined): SwarmMemberPhase {
  const wakeMode = rawWakeMode?.trim().toLowerCase();
  return wakeMode === "mentions" || wakeMode === "anything" ? "waiting" : "working";
}

function normalizePhase(
  rawPhase: string | undefined,
  rawDesiredState: string | undefined,
  rawWakeMode: string | undefined,
  killed: boolean,
): SwarmMemberPhase {
  const desiredState = rawDesiredState?.trim().toLowerCase();
  if (killed || desiredState === "killed") return "killed";
  const phase = rawPhase?.trim().toLowerCase();
  switch (phase) {
    case "working":
      return "working";
    case "waiting":
    case "parked":
    case "idle":
      return "waiting";
    case "stopped":
    case "exited":
    case "closed":
      return "stopped";
    case "killed":
      return "killed";
    case "running":
    case "starting":
      return phaseFromWakeMode(rawWakeMode);
  }
  switch (desiredState) {
    case "stopped":
      return "stopped";
    case "running":
      return phaseFromWakeMode(rawWakeMode);
    default:
      return "unknown";
  }
}

interface ReadOptions {
  signal?: AbortSignal;
  isEnabled?: () => boolean;
  strict?: boolean;
  cache?: BoardCache;
}

function checkActive(options: ReadOptions) {
  options.signal?.throwIfAborted();
  if (options.isEnabled && !options.isEnabled()) throw new Error("Local activity disabled");
}

function handleReadError(error: unknown, options: ReadOptions) {
  if (options.strict && (error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
}

async function readJsonFile(
  filePath: string,
  options: ReadOptions,
): Promise<{ data: unknown; mtimeMs: number } | null> {
  let handle;
  try {
    checkActive(options);
    handle = await open(filePath, "r");
    checkActive(options);
    const info = await handle.stat();
    if (!info.isFile() || info.size > MAX_JSON_BYTES) return null;
    checkActive(options);
    const raw = await handle.readFile({ encoding: "utf8" });
    return { data: JSON.parse(raw), mtimeMs: info.mtimeMs };
  } catch (error) {
    handleReadError(error, options);
    return null;
  } finally {
    await handle?.close();
  }
}

async function visitJsonlLines(
  filePath: string,
  onLine: (line: string) => void,
  options: ReadOptions,
  shouldRead?: (mtimeMs: number, size: number) => boolean,
): Promise<number | null> {
  let handle;
  try {
    checkActive(options);
    handle = await open(filePath, "r");
    checkActive(options);
    const info = await handle.stat();
    if (!info.isFile()) return null;
    if (shouldRead && !shouldRead(info.mtimeMs, info.size)) return info.mtimeMs;
    let offset = Math.max(0, info.size - MAX_JSONL_BYTES);
    let discarding = offset > 0;
    let parts: Buffer[] = [];
    let length = 0;
    const flush = () => {
      if (!discarding && length) {
        const line = Buffer.concat(parts, length).toString("utf8").replace(/\r$/, "");
        if (line) onLine(line);
      }
      parts = [];
      length = 0;
      discarding = false;
    };

    while (offset < info.size) {
      checkActive(options);
      const buffer = Buffer.allocUnsafe(Math.min(READ_CHUNK_BYTES, info.size - offset));
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, offset);
      if (!bytesRead) throw new Error("File truncated during read");
      offset += bytesRead;
      const chunk = buffer.subarray(0, bytesRead);
      for (let start = 0; start < bytesRead;) {
        const newline = chunk.indexOf(0x0a, start);
        const end = newline === -1 ? bytesRead : newline;
        if (!discarding) {
          length += end - start;
          if (length > MAX_LINE_BYTES) {
            discarding = true; // Never parse a suffix, even at EOF.
            parts = [];
          } else {
            parts.push(chunk.subarray(start, end));
          }
        }
        if (newline === -1) break;
        flush();
        start = newline + 1;
      }
    }
    flush();
    return info.mtimeMs;
  } catch (error) {
    handleReadError(error, options);
    return null;
  } finally {
    await handle?.close();
  }
}

export interface SwarmMembersAndPlan {
  title?: string;
  plan?: SwarmPlan;
  members: SwarmMember[];
  membersKnown: boolean;
  mtimeMs: number;
}

export async function readSwarmMembersAndPlan(
  appDataDir: string,
  nativeSessionId: string,
  options: ReadOptions = {},
): Promise<SwarmMembersAndPlan | null> {
  if (!isSafeSessionId(nativeSessionId)) return null;
  const dir = swarmDir(appDataDir, nativeSessionId);
  const [membersFile, planFile] = await Promise.all([
    readJsonFile(path.join(dir, "members.json"), options),
    readJsonFile(path.join(dir, "plan.json"), options),
  ]);
  const parsedPlan = planFile ? rawPlanSchema.safeParse(planFile.data) : null;
  const plan = parsedPlan?.success ? parsedPlan.data : undefined;

  const parsedMembersFile = membersFile ? rawMembersFileSchema.safeParse(membersFile.data) : null;
  if (!parsedMembersFile?.success && !plan) return null;

  const members: SwarmMember[] = [];
  const rawMembers = parsedMembersFile?.success ? (parsedMembersFile.data.members ?? {}) : {};
  for (const [name, entry] of Object.entries(rawMembers)) {
    const parsed = rawSwarmMemberSchema.safeParse(entry);
    if (!parsed.success || !isSafeSessionId(parsed.data.conversation_id)) continue;
    const raw = parsed.data;
    const phase = normalizePhase(raw.phase, raw.desired_state, raw.wake_mode, raw.killed === true);
    const role = trimmedString(raw.role);
    const model =
      trimmedString(raw.applied_model) ??
      trimmedString(raw.model) ??
      trimmedString(raw.desired_model);
    const desiredState = trimmedString(raw.desired_state);
    const workspaceMode = trimmedString(raw.workspace_mode);
    const workspace = trimmedString(raw.workspace);
    const task = trimmedString(plan?.tasks[name]);
    members.push({
      name,
      conversationId: raw.conversation_id,
      ...(role ? { role } : {}),
      ...(model ? { model } : {}),
      ...(desiredState ? { desiredState } : {}),
      ...(workspaceMode ? { workspaceMode } : {}),
      ...(workspace ? { workspace } : {}),
      phase,
      killed: phase === "killed",
      ...(raw.last_read_seq !== undefined ? { lastReadSeq: raw.last_read_seq } : {}),
      ...(task ? { task } : {}),
    });
  }

  const title = parsedMembersFile?.success
    ? trimmedString(parsedMembersFile.data.title)
    : undefined;
  const mtimeMs = Math.max(membersFile?.mtimeMs ?? 0, planFile?.mtimeMs ?? 0);
  return {
    ...(title ? { title } : {}),
    ...(plan ? { plan } : {}),
    members,
    membersKnown: parsedMembersFile?.success === true,
    mtimeMs,
  };
}

interface BoardResult {
  board: SwarmBoardPost[];
  totalBoardCount: number;
  boardTruncated: boolean;
  mtimeMs: number | null;
}

// One entry per subscription. Cache only the bounded, sanitized result.
interface BoardCache {
  entry?: { path: string; size: number; result: BoardResult };
}

async function readBoardPosts(boardPath: string, options: ReadOptions): Promise<BoardResult> {
  let size = 0;
  let cached: BoardResult | undefined;
  const board: SwarmBoardPost[] = [];
  let totalBoardCount = 0;

  const mtimeMs = await visitJsonlLines(boardPath, (line) => {
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(line);
    } catch {
      return;
    }
    const parsed = rawBoardPostSchema.safeParse(parsedJson);
    if (!parsed.success) return;
    totalBoardCount += 1;
    const kind = trimmedString(parsed.data.kind);
    board.push({
      seq: parsed.data.seq,
      agent: parsed.data.agent,
      text: clippedText(parsed.data.text, MAX_POST_TEXT_LENGTH),
      time: parsed.data.time,
      ...(kind ? { kind } : {}),
    });
    if (board.length > MAX_BOARD_POSTS) {
      board.shift();
    }
  }, options, (mtime, bytes) => {
    size = bytes;
    const entry = options.cache?.entry;
    if (entry?.path === boardPath && entry.size === bytes && entry.result.mtimeMs === mtime) {
      cached = entry.result;
      return false;
    }
    return true;
  });
  if (cached) return cached;
  const result = {
    board,
    totalBoardCount,
    boardTruncated: size > MAX_JSONL_BYTES || totalBoardCount > MAX_BOARD_POSTS,
    mtimeMs,
  };
  if (options.cache) {
    options.cache.entry = mtimeMs === null ? undefined : { path: boardPath, size, result };
  }
  return result;
}

interface PendingRootCall {
  name: string;
  args: JsonValue;
}

async function readChildTranscriptSettlement(
  transcriptPath: string,
  options: ReadOptions,
): Promise<{ settled: boolean; mtimeMs: number | null }> {
  let sawPlanner = false;
  let lastPlannerHadToolCalls = false;
  let lastPlannerStatus: string | undefined;
  let pendingCalls = 0;

  const mtimeMs = await visitJsonlLines(transcriptPath, (line) => {
    const step = parseRawStep(line);
    if (!step) return;
    if (step.type === "PLANNER_RESPONSE") {
      sawPlanner = true;
      const calls = parseRawToolCalls(step);
      lastPlannerHadToolCalls = calls.length > 0;
      pendingCalls = calls.length;
      lastPlannerStatus = typeof step.status === "string" ? step.status : undefined;
      return;
    }
    if (step.type === "GENERIC" && pendingCalls > 0) {
      pendingCalls -= 1;
    }
  }, options);

  if (mtimeMs === null) {
    return { settled: true, mtimeMs: null };
  }
  const settled =
    pendingCalls === 0 &&
    ((sawPlanner && !lastPlannerHadToolCalls) ||
      lastPlannerStatus === "ERROR" ||
      lastPlannerStatus === "CANCELED");
  return { settled, mtimeMs };
}

async function readTranscriptSubagents(
  appDataDir: string,
  nativeSessionId: string,
  excludedIds: Set<string>,
  options: ReadOptions,
): Promise<{ subagents: SwarmSubagentSummary[]; mtimeMs: number | null }> {
  const transcriptPath = defaultTranscriptPath(appDataDir, nativeSessionId);
  const byId = new Map<string, SwarmSubagentSummary>();
  const pending: PendingRootCall[] = [];
  const receivedReply = new Set<string>();

  const mtimeMs = await visitJsonlLines(transcriptPath, (line) => {
    const step = parseRawStep(line);
    if (!step) return;
    if (step.type === "PLANNER_RESPONSE") {
      pending.length = 0;
      for (const call of parseRawToolCalls(step)) {
        const name = typeof call.name === "string" ? call.name : "tool";
        pending.push({ name, args: decodeTranscriptArgs(call.args) });
      }
      return;
    }
    if (step.type === "SYSTEM_MESSAGE" && typeof step.content === "string") {
      const sender = SENDER_RE.exec(step.content)?.[1];
      if (!sender) return;
      if (sender === "system") {
        const idleMatch = IDLE_NOTICE_RE.exec(extractSystemMessageBody(step.content));
        if (!idleMatch) return;
        const id = idleMatch[1]!;
        const target = byId.get(id);
        if (target && target.status !== "closed") target.status = "idle";
        receivedReply.delete(id);
        return;
      }
      const target = byId.get(sender);
      if (target && target.status === "running") {
        receivedReply.add(sender);
      }
      return;
    }
    if (step.type !== "GENERIC") return;
    const call = pending.shift();
    if (!call) return;
    const rawContent = typeof step.content === "string" ? stripTimestampHeaders(step.content) : "";
    const status = genericToolStatus(typeof step.status === "string" ? step.status : undefined);
    if (call.name === "invoke_subagent" && rawContent.includes(SUBAGENT_CREATED_MARKER)) {
      const created = parseCreatedSubagent(rawContent);
      if (!created || created.conversationId === nativeSessionId) return;
      if (excludedIds.has(created.conversationId)) return;
      const parsed = parseInvokeSubagentInput(call.args);
      const prompt = parsed?.prompt ? clippedText(parsed.prompt, MAX_PROMPT_LENGTH) : undefined;
      receivedReply.delete(created.conversationId);
      byId.set(created.conversationId, {
        conversationId: created.conversationId,
        ...(parsed?.role ? { role: parsed.role } : {}),
        ...(parsed?.typeName ? { typeName: parsed.typeName } : {}),
        status: "running",
        ...(prompt ? { prompt } : {}),
      });
      return;
    }
    if (call.name === "manage_subagents" && status === "completed") {
      const managed = parseManageSubagentsInput(call.args);
      if (managed?.action === "kill" && managed.conversationIds) {
        for (const id of managed.conversationIds) {
          const target = byId.get(id);
          if (target) target.status = "closed";
        }
      } else if (managed?.action === "kill_all") {
        for (const target of byId.values()) target.status = "closed";
      } else if (managed?.action === "list") {
        const list = parseManagedSubagentsList(rawContent);
        for (const entry of list ?? []) {
          const target = byId.get(entry.conversationId);
          if (target && target.status !== "closed" && entry.state === "idle") {
            target.status = "idle";
          }
        }
      }
      return;
    }
    if (call.name === "send_message" && status === "completed") {
      const recipient = parseSendMessageInput(call.args)?.recipient;
      if (!recipient) return;
      receivedReply.delete(recipient);
      const target = byId.get(recipient);
      if (target && target.status === "idle") target.status = "running";
    }
  }, options);

  let maxMtimeMs = mtimeMs;
  for (const id of receivedReply) {
    const target = byId.get(id);
    if (!target || target.status !== "running") continue;
    const childResult = await readChildTranscriptSettlement(
      defaultTranscriptPath(appDataDir, id), options,
    );
    if (childResult.settled) target.status = "idle";
    if (maxMtimeMs !== null && childResult.mtimeMs !== null) {
      maxMtimeMs = Math.max(maxMtimeMs, childResult.mtimeMs);
    }
  }

  return { subagents: [...byId.values()], mtimeMs: maxMtimeMs };
}

export async function readSwarmBoardState(
  appDataDir: string,
  nativeSessionId: string,
  options: ReadOptions = {},
): Promise<SwarmBoardSnapshot | null> {
  if (!isSafeSessionId(nativeSessionId)) return null;
  const dir = swarmDir(appDataDir, nativeSessionId);

  const [metaFile, membersAndPlan, boardResult] = await Promise.all([
    readJsonFile(path.join(dir, "swarm.json"), options),
    readSwarmMembersAndPlan(appDataDir, nativeSessionId, options),
    readBoardPosts(path.join(dir, "board.jsonl"), options),
  ]);

  const parsedMeta = metaFile ? swarmMetaSchema.safeParse(metaFile.data) : null;
  const meta = parsedMeta?.success ? parsedMeta.data : undefined;

  const memberIds = new Set((membersAndPlan?.members ?? []).map((member) => member.conversationId));
  const { subagents, mtimeMs: transcriptMtimeMs } = await readTranscriptSubagents(
    appDataDir,
    nativeSessionId,
    memberIds,
    options,
  );

  const hasSwarmData =
    meta !== undefined ||
    (membersAndPlan !== null &&
      (membersAndPlan.members.length > 0 ||
        membersAndPlan.title !== undefined ||
        membersAndPlan.plan !== undefined)) ||
    boardResult.totalBoardCount > 0;
  if (!hasSwarmData && subagents.length === 0) {
    return null;
  }

  let maxMtimeMs = Math.max(
    metaFile?.mtimeMs ?? 0,
    membersAndPlan?.mtimeMs ?? 0,
    boardResult.mtimeMs ?? 0,
    subagents.length > 0 ? (transcriptMtimeMs ?? 0) : 0,
  );
  if (maxMtimeMs <= 0) {
    // Fallback if a filesystem omits mtimes.
    checkActive(options);
    const dirInfo = await stat(dir).catch(() => null);
    maxMtimeMs = dirInfo?.mtimeMs ?? 0;
  }

  const swarmId = trimmedString(meta?.swarm_id);
  const backend = trimmedString(meta?.backend);
  const createdAt = trimmedString(meta?.created_at);

  return {
    ...(swarmId ? { swarmId } : {}),
    ...(membersAndPlan?.title ? { title: membersAndPlan.title } : {}),
    ...(backend ? { backend } : {}),
    ...(createdAt ? { createdAt } : {}),
    ...(membersAndPlan?.plan ? { plan: membersAndPlan.plan } : {}),
    members: membersAndPlan?.members ?? [],
    board: boardResult.board,
    totalBoardCount: boardResult.totalBoardCount,
    boardTruncated: boardResult.boardTruncated,
    subagents,
    updatedAt: new Date(maxMtimeMs).toISOString(),
  };
}
