import type { Vulnerability } from "@/types/issues";
import {
  parseRunJson,
  parseVulnerabilitiesJson,
  type ParsedRunSummary,
} from "@/lib/local-run-parser";

/**
 * Data seam for the local viewer: fetches against the local Python server's
 * JSON endpoints (same origin, relative URLs), producing the in-memory
 * `LoadedRun` shape the UI renders plus a `finished` flag driving live polling.
 *
 * The server serves a live in-progress run and a finished one identically; the
 * only signal is `run.finished`.
 */

/** A transcript agent as emitted by GET /api/transcript (already parsed). */
export interface TranscriptAgent {
  id: string;
  name: string;
  parent_id: string | null;
  status: string;
  created_at: string;
  updated_at: string;
}

/** Chat/tool event data as emitted by GET /api/transcript. */
export interface TranscriptEvent {
  id: string;
  type: "chat" | "tool";
  agent_id: string;
  timestamp: string;
  version: number;
  data: Record<string, unknown>;
}

export interface Transcript {
  agents: TranscriptAgent[];
  events: TranscriptEvent[];
  approval_history?: ApprovalHistoryEntry[];
}

export interface ApprovalHistoryEntry {
  agent_id: string;
  content: string;
  timestamp: string;
  summary?: string;
}

export interface PendingApproval {
  approval_id: string;
  agent_id: string;
  agent_name: string;
  reason: string | null;
  summary: string;
  expires_at: string;
}

export interface ApprovalState {
  pending: PendingApproval[];
  can_decide: boolean;
  on_timeout?: string;
}

export async function fetchApprovals(runName?: string | null): Promise<ApprovalState> {
  return await getJson("/api/approvals" + runQuery(runName)) as ApprovalState;
}

export async function decideApproval(approvalId: string, approved: boolean, runName?: string | null) {
  return postJson("/api/approvals/decide", { approval_id: approvalId, approved, run: runName });
}

/**
 * One MCP connection's non-secret status, as persisted to run.json by the
 * engine under `mcp_connection_status` and surfaced verbatim by GET /api/run.
 * Only name / provider / tool_count / dead ride here; never config, url, or
 * token. `dead` means the connection's live session gave up reconnecting.
 */
export interface McpConnectionStatus {
  name: string;
  provider: string | null;
  toolCount: number;
  dead: boolean;
}

/**
 * Read the MCP connection roster out of a raw run record. Tolerates the field
 * being absent (older runs, or a run with no MCP) and any malformed entry,
 * yielding an empty list rather than throwing.
 */
export function parseMcpConnectionStatus(raw: Record<string, unknown>): McpConnectionStatus[] {
  const list = raw?.mcp_connection_status;
  if (!Array.isArray(list)) return [];
  return list.flatMap((entry) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return [];
    const record = entry as Record<string, unknown>;
    const name = typeof record.name === "string" ? record.name.trim() : "";
    if (!name) return [];
    const provider = typeof record.provider === "string" && record.provider.trim() ? record.provider.trim() : null;
    const toolCount = typeof record.tool_count === "number" ? record.tool_count : 0;
    const dead = record.dead === true;
    return [{ name, provider, toolCount, dead }];
  });
}

export interface LoadedRun {
  summary: ParsedRunSummary;
  /** Whole raw run record (for llm_usage, targets_info details, etc.). */
  raw: Record<string, unknown>;
  finished: boolean;
  vulnerabilities: Vulnerability[];
  reportMarkdown: string | null;
  transcript: Transcript;
}

async function getJson(path: string): Promise<unknown> {
  const res = await fetch(path, { cache: "no-store" });
  if (!res.ok) throw new Error(`${path} responded ${res.status}`);
  return res.json();
}

/** Build a ``?run=<name>`` suffix for run-scoped data endpoints. */
function runQuery(runName?: string | null): string {
  return runName ? `?run=${encodeURIComponent(runName)}` : "";
}

export async function fetchRunSummary(runName?: string | null): Promise<{
  summary: ParsedRunSummary;
  raw: Record<string, unknown>;
  finished: boolean;
}> {
  const raw = (await getJson("/api/run" + runQuery(runName))) as Record<string, unknown>;
  // parseRunJson tolerates extra keys and takes raw TEXT.
  const summary = parseRunJson(JSON.stringify(raw));
  const finished = raw.finished === true;
  return { summary, raw, finished };
}

export async function fetchVulnerabilities(
  runId: string | null,
  runName?: string | null
): Promise<Vulnerability[]> {
  const arr = await getJson("/api/vulnerabilities" + runQuery(runName));
  return parseVulnerabilitiesJson(JSON.stringify(arr), runId);
}

export async function fetchReportMarkdown(runName?: string | null): Promise<string | null> {
  const obj = (await getJson("/api/report" + runQuery(runName))) as { markdown?: string };
  return obj?.markdown ?? null;
}

export async function fetchTranscript(runName?: string | null): Promise<Transcript> {
  const obj = (await getJson("/api/transcript" + runQuery(runName))) as Partial<Transcript>;
  return {
    agents: Array.isArray(obj?.agents) ? obj.agents : [],
    events: Array.isArray(obj?.events) ? obj.events : [],
    approval_history: Array.isArray(obj?.approval_history) ? obj.approval_history : [],
  };
}

/** One-shot fetch of every endpoint (used on mount and on final settle). */
export async function fetchAll(runName?: string | null): Promise<LoadedRun> {
  const { summary, raw, finished } = await fetchRunSummary(runName);
  const [vulnerabilities, reportMarkdown, transcript] = await Promise.all([
    fetchVulnerabilities(summary.runId, runName).catch(() => [] as Vulnerability[]),
    fetchReportMarkdown(runName).catch(() => null),
    fetchTranscript(runName).catch(() => ({ agents: [], events: [] }) as Transcript),
  ]);
  return { summary, raw, finished, vulnerabilities, reportMarkdown, transcript };
}

// ---------------------------------------------------------------------------
// Run history + email auth + report send
//
// These endpoints back the "Your runs" sidebar section. Auth and report-send
// responses carry a meaningful JSON body on non-2xx statuses (an ``error``
// code), so they read the body regardless of status rather than throwing.
// ---------------------------------------------------------------------------

export interface RunSeverityCounts {
  critical: number;
  high: number;
  medium: number;
  low: number;
}

export interface RunListEntry {
  name: string;
  target: string | null;
  scan_mode: string | null;
  status: string | null;
  start_time: string | null;
  end_time: string | null;
  finished: boolean;
  severity_counts: RunSeverityCounts;
}

export interface RunsPayload {
  locked: boolean;
  count: number;
  runs: RunListEntry[];
}

export interface AuthStatus {
  verified: boolean;
  email: string | null;
}

export type OtpStartResult = { ok: true } | { ok: false; error: string };
export type OtpVerifyResult =
  | { verified: true; email: string }
  | { verified: false; error: string };
export type SendReportResult =
  | { ok: true; password: string; filename: string }
  | { ok: false; error: string };

async function postJson(
  path: string,
  body: Record<string, unknown>
): Promise<{ ok: boolean; status: number; data: Record<string, unknown> }> {
  const res = await fetch(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    cache: "no-store",
  });
  let data: Record<string, unknown> = {};
  try {
    const parsed = await res.json();
    if (parsed && typeof parsed === "object") data = parsed as Record<string, unknown>;
  } catch {
    /* empty or non-JSON body */
  }
  return { ok: res.ok, status: res.status, data };
}

export async function fetchRuns(): Promise<RunsPayload> {
  const obj = (await getJson("/api/runs")) as Partial<RunsPayload>;
  return {
    locked: obj?.locked ?? true,
    count: typeof obj?.count === "number" ? obj.count : 0,
    runs: Array.isArray(obj?.runs) ? (obj.runs as RunListEntry[]) : [],
  };
}

export interface Capabilities {
  can_steer: boolean;
  can_setup: boolean;
}

export type SteerResult = { ok: true } | { ok: false; error: string };

/**
 * GET /api/capabilities. can_steer is true only inside a live scan process;
 * can_setup is true only in desktop mode (``strix gui``), which serves the
 * start screen and its setup commands.
 */
export async function fetchCapabilities(): Promise<Capabilities> {
  const obj = (await getJson("/api/capabilities")) as Partial<Capabilities>;
  return { can_steer: obj?.can_steer === true, can_setup: obj?.can_setup === true };
}

// ---------------------------------------------------------------------------
// Desktop mode: start screen state and setup commands
// ---------------------------------------------------------------------------

export interface SetupMessage {
  id: string;
  text: string;
  level: string;
}

export interface EnvironmentIssue {
  id: string;
  label: string;
  ok: boolean;
  blocking: boolean;
  detail: string;
  fix: string;
}

export interface EnvironmentState {
  docker: boolean;
  image_present: boolean | null;
  ok: boolean;
  issues: EnvironmentIssue[];
}

export interface ScanPreset {
  name: string;
  targets: string[];
  instruction: string;
  model: string;
}

export interface QueuedScan {
  targets: string[];
  instruction: string;
  model: string;
}

export interface SetupState {
  scan_started: boolean;
  scan_running: boolean;
  active_run_id: string | null;
  targets: string[];
  working_dir: string;
  pending_mount: string;
  instruction: string;
  model: string;
  model_options: string[];
  has_api_key: boolean;
  api_base: string;
  scan_mode: string;
  messages: SetupMessage[];
  error: string | null;
  has_run: boolean;
  queue: QueuedScan | null;
  environment: EnvironmentState | null;
}

function parseEnvironment(value: unknown): EnvironmentState | null {
  if (!value || typeof value !== "object") return null;
  const obj = value as Record<string, unknown>;
  const issues = Array.isArray(obj.issues)
    ? obj.issues
        .filter((issue): issue is Record<string, unknown> => !!issue && typeof issue === "object")
        .map((issue) => ({
          id: String(issue.id ?? ""),
          label: String(issue.label ?? ""),
          ok: issue.ok === true,
          blocking: issue.blocking === true,
          detail: String(issue.detail ?? ""),
          fix: String(issue.fix ?? ""),
        }))
    : [];
  return {
    docker: obj.docker === true,
    image_present: typeof obj.image_present === "boolean" ? obj.image_present : null,
    ok: obj.ok === true,
    issues,
  };
}

/** GET /api/setup. The desktop start screen state (``strix gui`` only). */
export async function fetchSetup(): Promise<SetupState> {
  const obj = (await getJson("/api/setup")) as Record<string, unknown>;
  const targets = Array.isArray(obj.targets) ? obj.targets.map((t) => String(t)) : [];
  const messages = Array.isArray(obj.messages)
    ? obj.messages
        .filter((m): m is Record<string, unknown> => !!m && typeof m === "object")
        .map((m) => ({
          id: String(m.id ?? ""),
          text: String(m.text ?? ""),
          level: String(m.level ?? "info"),
        }))
    : [];
  return {
    scan_started: obj.scan_started === true,
    targets,
    working_dir: typeof obj.working_dir === "string" ? obj.working_dir : "",
    pending_mount: typeof obj.pending_mount === "string" ? obj.pending_mount : "",
    instruction: typeof obj.instruction === "string" ? obj.instruction : "",
    model: typeof obj.model === "string" ? obj.model : "",
    model_options: Array.isArray(obj.model_options)
      ? obj.model_options.map((m) => String(m))
      : [],
    has_api_key: obj.has_api_key === true,
    api_base: typeof obj.api_base === "string" ? obj.api_base : "",
    scan_mode: typeof obj.scan_mode === "string" ? obj.scan_mode : "deep",
    messages,
    error: typeof obj.error === "string" && obj.error ? obj.error : null,
    has_run: obj.has_run === true,
    scan_running: obj.scan_running === true,
    active_run_id: typeof obj.active_run_id === "string" ? obj.active_run_id : null,
    queue: obj.queue && typeof obj.queue === "object" ? (obj.queue as QueuedScan) : null,
    environment: parseEnvironment(obj.environment),
  };
}

export type SetupActionResult = { ok: true } | { ok: false; error: string };

async function setupPost(
  path: string,
  body: Record<string, unknown>
): Promise<SetupActionResult> {
  const { ok, data } = await postJson(path, body);
  if (ok && data.ok === true) return { ok: true };
  return { ok: false, error: String(data.error ?? "unavailable") };
}

export const addSetupTarget = (target: string) =>
  setupPost("/api/setup/target", { target });

export const removeSetupTarget = (target: string) =>
  setupPost("/api/setup/remove-target", { target });

export const setSetupInstruction = (instruction: string) =>
  setupPost("/api/setup/instruction", { instruction });

export const setSetupModel = (model: string) =>
  setupPost("/api/setup/model", { model });

export const startSetupScan = (mountWorkingDir: boolean) =>
  setupPost("/api/setup/start", { mount_working_dir: mountWorkingDir });

export const confirmSetupMount = (approved: boolean) =>
  setupPost("/api/setup/confirm-mount", { approved });

export const requestNewScan = () => setupPost("/api/setup/new", {});

export const setSetupCredentials = (apiKey: string, apiBase: string) =>
  setupPost("/api/setup/credentials", { api_key: apiKey, api_base: apiBase });

export const stopScan = () => setupPost("/api/setup/stop", {});

export const repeatRun = (run: string) => setupPost("/api/setup/repeat", { run });

export const applyPreset = (name: string) => setupPost("/api/setup/preset/apply", { name });

export const deletePreset = (name: string) =>
  setupPost("/api/setup/preset/delete", { name });

export const savePreset = (
  name: string,
  targets: string[],
  instruction: string,
  model: string
) => setupPost("/api/setup/preset", { name, targets, instruction, model });

export const queueSetupScan = (targets: string[], instruction: string, model: string) =>
  setupPost("/api/setup/queue", { targets, instruction, model });

export async function pickFolder(): Promise<string> {
  const { ok, data } = await postJson("/api/setup/pick-folder", {});
  return ok && typeof data.path === "string" ? data.path : "";
}

export async function fetchPresets(): Promise<ScanPreset[]> {
  try {
    const obj = (await getJson("/api/presets")) as { presets?: unknown };
    return Array.isArray(obj.presets) ? (obj.presets as ScanPreset[]) : [];
  } catch {
    return [];
  }
}

export interface UpdateInfo {
  current: string;
  latest: string;
  command: string;
}

export async function fetchUpdate(): Promise<UpdateInfo | null> {
  try {
    const obj = (await getJson("/api/update")) as { update?: UpdateInfo | null };
    return obj.update ?? null;
  } catch {
    return null;
  }
}

export async function shutdownApp(): Promise<boolean> {
  const { ok } = await postJson("/api/shutdown", {});
  return ok;
}

/** Download the run report locally; returns the PDF password (empty for Markdown). */
export async function downloadReport(
  format: "pdf" | "md",
  runName?: string | null
): Promise<{ ok: boolean; error?: string; password?: string }> {
  const query = new URLSearchParams({ format });
  if (runName) query.set("run", runName);
  try {
    const res = await fetch(`/api/report/download?${query.toString()}`, { cache: "no-store" });
    if (!res.ok) {
      let error = `download failed (${res.status})`;
      try {
        const body = (await res.json()) as { error?: string };
        if (body.error) error = body.error;
      } catch {
        /* not JSON */
      }
      return { ok: false, error };
    }
    const disposition = res.headers.get("Content-Disposition") || "";
    const match = /filename="([^"]+)"/.exec(disposition);
    const filename = match ? match[1] : `strix-report.${format}`;
    const blob = await res.blob();
    const link = document.createElement("a");
    link.href = URL.createObjectURL(blob);
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(link.href);
    return { ok: true, password: res.headers.get("X-Report-Password") ?? undefined };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : "download failed" };
  }
}

/** POST /api/agents/steer. Sends a steering instruction to a running agent. */
export async function steerAgent(agentId: string, message: string): Promise<SteerResult> {
  const { ok, data } = await postJson("/api/agents/steer", {
    agent_id: agentId,
    message,
  });
  if (ok && data.ok === true) return { ok: true };
  return { ok: false, error: String(data.error ?? "unavailable") };
}

export type SubmitFeedbackResult = { ok: true } | { ok: false; error: string };

/**
 * POST /api/feedback. Sends a feedback message plus a work email (no
 * verification) to the local server, which relays it to Strix.
 */
export async function submitFeedback(
  message: string,
  email: string
): Promise<SubmitFeedbackResult> {
  const { ok, data } = await postJson("/api/feedback", { message, email });
  if (ok && data.ok === true) return { ok: true };
  return { ok: false, error: String(data.error ?? "unavailable") };
}

export async function fetchAuthStatus(): Promise<AuthStatus> {
  const obj = (await getJson("/api/auth/status")) as Partial<AuthStatus>;
  return { verified: obj?.verified === true, email: obj?.email ?? null };
}

export async function otpStart(email: string): Promise<OtpStartResult> {
  const { ok, data } = await postJson("/api/auth/otp/start", { email });
  if (ok && data.ok === true) return { ok: true };
  return { ok: false, error: String(data.error ?? "unavailable") };
}

export async function otpVerify(email: string, code: string): Promise<OtpVerifyResult> {
  const { ok, data } = await postJson("/api/auth/otp/verify", { email, code });
  if (ok && data.verified === true) {
    return { verified: true, email: String(data.email ?? email) };
  }
  return { verified: false, error: String(data.error ?? "invalid_code") };
}

export async function forgetAuth(): Promise<void> {
  await postJson("/api/auth/forget", {});
}

export async function sendReport(runName?: string | null): Promise<SendReportResult> {
  const { ok, data } = await postJson("/api/report/send", runName ? { run: runName } : {});
  if (ok && data.ok === true) {
    return {
      ok: true,
      password: String(data.password ?? ""),
      filename: String(data.filename ?? "strix-report.pdf"),
    };
  }
  return { ok: false, error: String(data.error ?? "unavailable") };
}
