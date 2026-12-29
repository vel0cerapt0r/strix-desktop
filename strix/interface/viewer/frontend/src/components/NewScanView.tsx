import { useCallback, useEffect, useState } from "react";
import {
  AlertCircle,
  AlertTriangle,
  CheckCircle2,
  Download,
  FolderOpen,
  KeyRound,
  Plus,
  Power,
  Rocket,
  Save,
  Trash2,
  X,
} from "lucide-react";
import {
  addSetupTarget,
  applyPreset,
  confirmSetupMount,
  deletePreset,
  fetchPresets,
  pickFolder,
  queueSetupScan,
  removeSetupTarget,
  savePreset,
  setSetupCredentials,
  setSetupInstruction,
  setSetupModel,
  shutdownApp,
  startSetupScan,
  type ScanPreset,
  type SetupState,
  type UpdateInfo,
} from "@/data/serverSource";

/**
 * Desktop start screen: the local equivalent of the terminal UI's setup view.
 * It reads its state from GET /api/setup and sends setup.* commands through
 * POST /api/setup/*. While a scan is running the same form queues the next
 * scan locally and sends it as one job when the current scan finishes.
 */
export default function NewScanView({
  setup,
  onRefresh,
  update,
  onClose,
  onDone,
}: {
  setup: SetupState;
  onRefresh: () => Promise<void> | void;
  update?: UpdateInfo | null;
  onClose?: () => void;
  onDone?: () => void;
}) {
  const queueMode = setup.scan_running;
  const [targetInput, setTargetInput] = useState("");
  const [queueTargets, setQueueTargets] = useState<string[]>([]);
  const [instruction, setInstruction] = useState(setup.instruction);
  const [model, setModel] = useState(setup.model);
  const [apiKey, setApiKey] = useState("");
  const [apiBase, setApiBase] = useState(setup.api_base);
  const [keyForm, setKeyForm] = useState(!setup.has_api_key);
  const [presets, setPresets] = useState<ScanPreset[]>([]);
  const [presetName, setPresetName] = useState("");
  const [saveName, setSaveName] = useState("");
  const [presetMessage, setPresetMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [shuttingDown, setShuttingDown] = useState(false);

  const targets = queueMode ? queueTargets : setup.targets;
  const errorText = formError ?? setup.error;

  // Server-side changes (preset applied, repeat run) update the form fields.
  useEffect(() => {
    setInstruction(setup.instruction);
    setModel(setup.model);
    setApiBase(setup.api_base);
    setKeyForm(!setup.has_api_key);
  }, [setup.instruction, setup.model, setup.api_base, setup.has_api_key]);

  useEffect(() => {
    let alive = true;
    void fetchPresets().then((next) => {
      if (alive) setPresets(next);
    });
    return () => {
      alive = false;
    };
  }, []);

  useEffect(() => {
    if (queueMode) setQueueTargets([]);
  }, [queueMode]);

  const reloadPresets = useCallback(async () => {
    setPresets(await fetchPresets());
  }, []);

  const run = useCallback(
    async (action: () => Promise<{ ok: true } | { ok: false; error: string }>) => {
      setFormError(null);
      const res = await action();
      if (!res.ok) {
        setFormError(res.error);
        return false;
      }
      await onRefresh();
      return true;
    },
    [onRefresh]
  );

  const requestNotifications = useCallback(() => {
    if (typeof Notification !== "undefined" && Notification.permission === "default") {
      void Notification.requestPermission();
    }
  }, []);

  const handleAddTarget = useCallback(async () => {
    const target = targetInput.trim();
    if (!target || busy) return;
    if (queueMode) {
      if (!queueTargets.includes(target)) setQueueTargets((prev) => [...prev, target]);
      setTargetInput("");
      return;
    }
    setBusy(true);
    const ok = await run(() => addSetupTarget(target));
    if (ok) setTargetInput("");
    setBusy(false);
  }, [busy, queueMode, queueTargets, run, targetInput]);

  const handleRemoveTarget = useCallback(
    async (target: string) => {
      if (busy) return;
      if (queueMode) {
        setQueueTargets((prev) => prev.filter((item) => item !== target));
        return;
      }
      setBusy(true);
      await run(() => removeSetupTarget(target));
      setBusy(false);
    },
    [busy, queueMode, run]
  );

  const handlePickFolder = useCallback(async () => {
    if (busy) return;
    setBusy(true);
    try {
      const path = await pickFolder();
      if (path) setTargetInput(path);
    } finally {
      setBusy(false);
    }
  }, [busy]);

  const handleStart = useCallback(async () => {
    if (busy) return;
    const pendingTarget = targetInput.trim();
    const hasTargets = targets.length > 0 || pendingTarget.length > 0;
    const trimmedInstruction = instruction.trim();
    const trimmedModel = model.trim();
    if (!hasTargets && !trimmedInstruction) {
      setFormError("Add a target or an instruction first.");
      return;
    }
    if (!trimmedModel) {
      setFormError("Enter a model name.");
      return;
    }
    requestNotifications();
    setBusy(true);
    setFormError(null);
    try {
      if (queueMode) {
        const nextTargets = pendingTarget && !queueTargets.includes(pendingTarget)
          ? [...queueTargets, pendingTarget]
          : queueTargets;
        if (nextTargets.length === 0) {
          setFormError("Queued scans need a target.");
          return;
        }
        const res = await queueSetupScan(nextTargets, trimmedInstruction, trimmedModel);
        if (!res.ok) {
          setFormError(res.error);
          return;
        }
        onDone?.();
        return;
      }
      if (pendingTarget && !setup.targets.includes(pendingTarget)) {
        const res = await addSetupTarget(pendingTarget);
        if (!res.ok) {
          setFormError(res.error);
          return;
        }
        setTargetInput("");
      }
      if (trimmedInstruction !== setup.instruction) {
        const res = await setSetupInstruction(trimmedInstruction);
        if (!res.ok) {
          setFormError(res.error);
          return;
        }
      }
      if (trimmedModel !== setup.model) {
        const res = await setSetupModel(trimmedModel);
        if (!res.ok) {
          setFormError(res.error);
          return;
        }
      }
      // With no target Strix needs the user's confirmation to mount the
      // working folder as a workspace; the prompt appears right after this.
      const res = await startSetupScan(!hasTargets);
      if (!res.ok) {
        setFormError(res.error);
        return;
      }
      await onRefresh();
      onDone?.();
    } finally {
      setBusy(false);
    }
  }, [
    busy,
    instruction,
    model,
    onDone,
    onRefresh,
    queueMode,
    queueTargets,
    requestNotifications,
    setup.instruction,
    setup.model,
    setup.targets,
    targetInput,
    targets.length,
  ]);

  const handleMount = useCallback(
    async (approved: boolean) => {
      if (busy) return;
      setBusy(true);
      await run(() => confirmSetupMount(approved));
      setBusy(false);
    },
    [busy, run]
  );

  const handleSaveCredentials = useCallback(async () => {
    if (busy) return;
    setBusy(true);
    const ok = await run(() => setSetupCredentials(apiKey.trim(), apiBase.trim()));
    if (ok) setApiKey("");
    setBusy(false);
  }, [apiBase, apiKey, busy, run]);

  const handleApplyPreset = useCallback(async () => {
    if (!presetName || busy) return;
    setPresetMessage(null);
    if (queueMode) {
      const preset = presets.find((item) => item.name === presetName);
      if (preset) {
        setQueueTargets(preset.targets);
        setInstruction(preset.instruction);
        setModel(preset.model || model);
        setPresetMessage(`Loaded "${preset.name}"`);
      }
      return;
    }
    setBusy(true);
    const ok = await run(() => applyPreset(presetName));
    if (ok) setPresetMessage(`Loaded "${presetName}"`);
    setBusy(false);
  }, [busy, model, presetName, presets, queueMode, run]);

  const handleSavePreset = useCallback(async () => {
    if (busy) return;
    const name = saveName.trim();
    if (!name) {
      setFormError("Enter a preset name.");
      return;
    }
    setBusy(true);
    const ok = await run(() => savePreset(name, targets, instruction, model));
    if (ok) {
      setPresetMessage(`Saved "${name}"`);
      setSaveName("");
      await reloadPresets();
    }
    setBusy(false);
  }, [busy, instruction, model, reloadPresets, run, saveName, targets]);

  const handleDeletePreset = useCallback(async () => {
    if (!presetName || busy) return;
    setBusy(true);
    const ok = await run(() => deletePreset(presetName));
    if (ok) {
      setPresetMessage(`Deleted "${presetName}"`);
      setPresetName("");
      await reloadPresets();
    }
    setBusy(false);
  }, [busy, presetName, reloadPresets, run]);

  const handleShutdown = useCallback(async () => {
    setShuttingDown(true);
    const ok = await shutdownApp();
    if (!ok) {
      setShuttingDown(false);
      setFormError("Could not stop Strix.");
    }
  }, []);

  const noTargets = targets.length === 0;
  // A target typed but not added yet is sent with Start, so the folder is only
  // used as a workspace when neither a listed target nor a pending one exists.
  const willUseFolder = noTargets && targetInput.trim().length === 0;
  const env = setup.environment;
  const issues = env?.issues ?? [];

  return (
    <div className="min-h-screen bg-black text-white">
      <div className="mx-auto max-w-2xl px-4 py-10 sm:py-16 space-y-6">
        <div className="flex items-center gap-2">
          <img src="./logo.png" alt="Strix" className="w-10 h-8 object-cover" />
          <span className="text-base font-medium tracking-tight text-white">Strix</span>
          <span className="flex h-5 items-center rounded bg-[rgba(255,255,255,0.08)] px-2 text-[11px] font-medium text-[#888]">
            Desktop
          </span>
          <div className="ml-auto flex items-center gap-2">
            <a
              href="/api/diagnostics"
              className="inline-flex items-center gap-1.5 rounded-lg border border-[#2a2a2a] px-2.5 py-1 text-xs text-[#aaa] transition-colors hover:border-[#555]"
              title="Download a diagnostics file with the environment and recent log"
            >
              <Download className="h-3.5 w-3.5" aria-hidden="true" />
              Diagnostics
            </a>
            <button
              onClick={() => void handleShutdown()}
              disabled={shuttingDown}
              className="inline-flex items-center gap-1.5 rounded-lg border border-[#2a2a2a] px-2.5 py-1 text-xs text-[#aaa] transition-colors hover:border-[#555] disabled:opacity-50"
              title="Stop the Strix desktop server"
            >
              <Power className="h-3.5 w-3.5" aria-hidden="true" />
              {shuttingDown ? "Stopping…" : "Quit"}
            </button>
          </div>
        </div>

        {update && (
          <div className="flex items-start gap-2 rounded-lg border border-amber-500/30 bg-amber-500/5 px-3 py-2">
            <AlertCircle className="mt-0.5 h-4 w-4 flex-shrink-0 text-amber-400" aria-hidden="true" />
            <p className="text-sm text-amber-200">
              A new version of Strix is available: {update.current} → {update.latest}. Run{" "}
              <code className="font-mono text-amber-100">{update.command}</code> to update.
            </p>
          </div>
        )}

        <div>
          <h1 className="text-2xl font-semibold text-white">
            {queueMode ? "Queue next scan" : "New scan"}
          </h1>
          <p className="mt-1 text-sm text-[#888]">
            {queueMode
              ? "A scan is running. This scan starts automatically when the current one finishes."
              : "Choose a target, tell Strix what to look for, and pick the model. No terminal needed."}
          </p>
        </div>

        {setup.pending_mount ? (
          <div className="rounded-xl border border-[#222] bg-[rgba(255,255,255,0.02)] p-6 space-y-4">
            <div className="flex items-center gap-2">
              <FolderOpen className="h-5 w-5 text-[#aaa]" aria-hidden="true" />
              <h2 className="text-base font-semibold text-white">Use this folder as workspace?</h2>
            </div>
            <p className="text-sm text-[#888]">
              No target was given. Strix can work inside this folder to complete your instruction:
            </p>
            <p className="rounded-lg border border-[#1f1f1f] bg-black px-3 py-2 font-mono text-xs text-[#ccc] break-all">
              {setup.pending_mount}
            </p>
            {errorText && <ErrorBanner message={errorText} />}
            <div className="flex flex-wrap gap-2">
              <button
                onClick={() => void handleMount(true)}
                disabled={busy}
                className="inline-flex items-center gap-1.5 rounded-lg bg-white px-4 py-2 text-sm font-semibold text-black transition-opacity hover:opacity-90 disabled:opacity-50"
              >
                <Rocket className="h-4 w-4" aria-hidden="true" />
                Allow and start
              </button>
              <button
                onClick={() => void handleMount(false)}
                disabled={busy}
                className="inline-flex items-center gap-1.5 rounded-lg border border-[#3a3a3a] bg-[rgba(255,255,255,0.05)] px-4 py-2 text-sm text-[#ddd] transition-colors hover:border-[#555] disabled:opacity-50"
              >
                Start without the folder
              </button>
            </div>
          </div>
        ) : (
          <div className="rounded-xl border border-[#222] bg-[rgba(255,255,255,0.02)] p-6 space-y-5">
            {errorText && <ErrorBanner message={errorText} />}

            {issues.length > 0 && (
              <section className="space-y-2 rounded-lg border border-[#2a2a2a] bg-black p-3">
                <h2 className="text-xs font-semibold uppercase tracking-wide text-[#888]">
                  Environment check
                </h2>
                <ul className="space-y-2">
                  {issues.map((issue) => (
                    <li key={issue.id} className="flex items-start gap-2 text-xs">
                      {issue.blocking ? (
                        <AlertTriangle
                          className="mt-0.5 h-3.5 w-3.5 flex-shrink-0 text-red-400"
                          aria-hidden="true"
                        />
                      ) : (
                        <AlertCircle
                          className="mt-0.5 h-3.5 w-3.5 flex-shrink-0 text-amber-400"
                          aria-hidden="true"
                        />
                      )}
                      <div>
                        <p className={issue.blocking ? "text-red-300" : "text-amber-200"}>
                          <span className="font-semibold">{issue.label}:</span> {issue.detail}
                        </p>
                        {issue.fix && <p className="text-[#777]">{issue.fix}</p>}
                      </div>
                    </li>
                  ))}
                </ul>
              </section>
            )}

            {setup.queue && (
              <div className="flex items-start gap-2 rounded-lg border border-[#2a2a2a] bg-black px-3 py-2">
                <CheckCircle2 className="mt-0.5 h-4 w-4 flex-shrink-0 text-emerald-400" aria-hidden="true" />
                <p className="text-xs text-[#aaa]">
                  Queued: {setup.queue.targets.join(", ")}
                  {setup.queue.instruction ? ` — ${setup.queue.instruction}` : ""}
                </p>
              </div>
            )}

            <section className="space-y-2">
              <label htmlFor="new-scan-target" className="block text-sm font-medium text-white">
                Target
              </label>
              <p className="text-xs text-[#666]">
                A URL, domain, GitHub repository, or local path. You can add more than one.
              </p>
              <div className="flex gap-2">
                <input
                  id="new-scan-target"
                  value={targetInput}
                  onChange={(e) => setTargetInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      void handleAddTarget();
                    }
                  }}
                  placeholder="https://example.com"
                  className="min-w-0 flex-1 rounded-lg border border-[#2a2a2a] bg-black px-3 py-2 font-mono text-sm text-white placeholder-[#555] outline-none focus:border-[#555]"
                />
                <button
                  onClick={() => void handlePickFolder()}
                  disabled={busy}
                  title="Choose a local folder"
                  aria-label="Choose a local folder"
                  className="inline-flex flex-shrink-0 items-center gap-1.5 rounded-lg border border-[#3a3a3a] bg-[rgba(255,255,255,0.05)] px-3 py-2 text-sm text-white transition-colors hover:border-[#555] disabled:opacity-40"
                >
                  <FolderOpen className="h-4 w-4" aria-hidden="true" />
                </button>
                <button
                  onClick={() => void handleAddTarget()}
                  disabled={busy || targetInput.trim().length === 0}
                  className="inline-flex flex-shrink-0 items-center gap-1.5 rounded-lg border border-[#3a3a3a] bg-[rgba(255,255,255,0.05)] px-3 py-2 text-sm text-white transition-colors hover:border-[#555] disabled:opacity-40"
                >
                  <Plus className="h-4 w-4" aria-hidden="true" />
                  Add
                </button>
              </div>
              {targets.length > 0 && (
                <ul className="flex flex-wrap gap-2 pt-1">
                  {targets.map((target) => (
                    <li
                      key={target}
                      className="inline-flex max-w-full items-center gap-1.5 rounded-full border border-[#333] bg-black px-3 py-1 text-xs text-[#ddd]"
                    >
                      <span className="truncate font-mono">{target}</span>
                      <button
                        onClick={() => void handleRemoveTarget(target)}
                        disabled={busy}
                        aria-label={`Remove ${target}`}
                        className="text-[#777] transition-colors hover:text-white disabled:opacity-40"
                      >
                        <X className="h-3.5 w-3.5" aria-hidden="true" />
                      </button>
                    </li>
                  ))}
                </ul>
              )}
              {noTargets && !queueMode && (
                <p className="pt-1 text-xs text-[#666]">
                  No target: Strix will work in{" "}
                  <span className="font-mono text-[#999]">{setup.working_dir || "the current folder"}</span>{" "}
                  as a workspace.
                </p>
              )}
            </section>

            <section className="space-y-2">
              <label htmlFor="new-scan-instruction" className="block text-sm font-medium text-white">
                Instruction <span className="font-normal text-[#666]">(optional)</span>
              </label>
              <textarea
                id="new-scan-instruction"
                value={instruction}
                onChange={(e) => setInstruction(e.target.value)}
                rows={4}
                placeholder="What should Strix focus on? For example: test the checkout flow for authentication bypass."
                className="w-full resize-y rounded-lg border border-[#2a2a2a] bg-black px-3 py-2 text-sm text-white placeholder-[#555] outline-none focus:border-[#555]"
              />
            </section>

            <section className="space-y-2">
              <label htmlFor="new-scan-model" className="block text-sm font-medium text-white">
                Model
              </label>
              <input
                id="new-scan-model"
                value={model}
                onChange={(e) => setModel(e.target.value)}
                list={queueMode ? undefined : "new-scan-model-options"}
                placeholder="provider/model"
                spellCheck={false}
                className="w-full rounded-lg border border-[#2a2a2a] bg-black px-3 py-2 font-mono text-sm text-white placeholder-[#555] outline-none focus:border-[#555]"
              />
              {!queueMode && (
                <datalist id="new-scan-model-options">
                  {setup.model_options.map((name) => (
                    <option key={name} value={name} />
                  ))}
                </datalist>
              )}
              <p className="text-xs text-[#666]">
                {queueMode
                  ? "The model is saved when the queued scan starts."
                  : "Saved to your Strix config for later scans. The API key stays as configured."}
              </p>
            </section>

            {!queueMode && (
              <section className="space-y-2 border-t border-[#1f1f1f] pt-4">
                <div className="flex items-center gap-1.5">
                  <KeyRound className="h-4 w-4 text-[#888]" aria-hidden="true" />
                  <h2 className="text-sm font-medium text-white">Provider connection</h2>
                </div>
                {setup.has_api_key && !keyForm ? (
                  <div className="flex items-center justify-between gap-2 text-xs">
                    <p className="flex items-center gap-1.5 text-[#888]">
                      <CheckCircle2 className="h-3.5 w-3.5 text-emerald-400" aria-hidden="true" />
                      API key saved{setup.api_base ? ` · ${setup.api_base}` : ""}
                    </p>
                    <button
                      onClick={() => setKeyForm(true)}
                      className="text-[#aaa] underline-offset-2 hover:text-white hover:underline"
                    >
                      Change
                    </button>
                  </div>
                ) : (
                  <div className="space-y-2">
                    <input
                      type="password"
                      value={apiKey}
                      onChange={(e) => setApiKey(e.target.value)}
                      placeholder={setup.has_api_key ? "Saved key (leave empty to keep)" : "API key"}
                      autoComplete="off"
                      spellCheck={false}
                      aria-label="API key"
                      className="w-full rounded-lg border border-[#2a2a2a] bg-black px-3 py-2 font-mono text-sm text-white placeholder-[#555] outline-none focus:border-[#555]"
                    />
                    <input
                      type="url"
                      value={apiBase}
                      onChange={(e) => setApiBase(e.target.value)}
                      placeholder="API base URL (optional, for local models)"
                      spellCheck={false}
                      aria-label="API base URL"
                      className="w-full rounded-lg border border-[#2a2a2a] bg-black px-3 py-2 font-mono text-sm text-white placeholder-[#555] outline-none focus:border-[#555]"
                    />
                    <button
                      onClick={() => void handleSaveCredentials()}
                      disabled={busy || (!apiKey.trim() && !setup.has_api_key)}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-[#3a3a3a] bg-[rgba(255,255,255,0.05)] px-3 py-1.5 text-xs text-white transition-colors hover:border-[#555] disabled:opacity-40"
                    >
                      Save connection
                    </button>
                  </div>
                )}
              </section>
            )}

            <section className="space-y-2 border-t border-[#1f1f1f] pt-4">
              <h2 className="text-sm font-medium text-white">Presets</h2>
              <div className="flex flex-wrap gap-2">
                <select
                  value={presetName}
                  onChange={(e) => setPresetName(e.target.value)}
                  aria-label="Saved presets"
                  className="min-w-0 flex-1 rounded-lg border border-[#2a2a2a] bg-black px-3 py-2 text-sm text-white outline-none focus:border-[#555]"
                >
                  <option value="">Choose a preset…</option>
                  {presets.map((preset) => (
                    <option key={preset.name} value={preset.name}>
                      {preset.name}
                    </option>
                  ))}
                </select>
                <button
                  onClick={() => void handleApplyPreset()}
                  disabled={busy || !presetName}
                  className="rounded-lg border border-[#3a3a3a] bg-[rgba(255,255,255,0.05)] px-3 py-2 text-sm text-white transition-colors hover:border-[#555] disabled:opacity-40"
                >
                  Load
                </button>
                <button
                  onClick={() => void handleDeletePreset()}
                  disabled={busy || !presetName}
                  aria-label="Delete preset"
                  className="inline-flex items-center rounded-lg border border-[#3a3a3a] bg-[rgba(255,255,255,0.05)] px-3 py-2 text-[#ddd] transition-colors hover:border-[#555] disabled:opacity-40"
                >
                  <Trash2 className="h-4 w-4" aria-hidden="true" />
                </button>
              </div>
              <div className="flex flex-wrap gap-2">
                <input
                  value={saveName}
                  onChange={(e) => setSaveName(e.target.value)}
                  placeholder="Save current setup as preset…"
                  aria-label="New preset name"
                  className="min-w-0 flex-1 rounded-lg border border-[#2a2a2a] bg-black px-3 py-2 text-sm text-white placeholder-[#555] outline-none focus:border-[#555]"
                />
                <button
                  onClick={() => void handleSavePreset()}
                  disabled={busy || !saveName.trim()}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-[#3a3a3a] bg-[rgba(255,255,255,0.05)] px-3 py-2 text-sm text-white transition-colors hover:border-[#555] disabled:opacity-40"
                >
                  <Save className="h-4 w-4" aria-hidden="true" />
                  Save
                </button>
              </div>
              {presetMessage && <p className="text-xs text-[#888]">{presetMessage}</p>}
            </section>

            <div className="flex flex-wrap items-center gap-3 pt-1">
              <button
                onClick={() => void handleStart()}
                disabled={busy}
                className="inline-flex items-center gap-1.5 rounded-lg bg-white px-4 py-2 text-sm font-semibold text-black transition-opacity hover:opacity-90 disabled:opacity-50"
              >
                <Rocket className="h-4 w-4" aria-hidden="true" />
                {busy
                  ? queueMode
                    ? "Queueing…"
                    : "Starting…"
                  : queueMode
                    ? "Queue for next"
                    : willUseFolder
                      ? "Continue"
                      : "Start scan"}
              </button>
              {queueMode && onClose && (
                <button
                  onClick={onClose}
                  className="rounded-lg border border-[#3a3a3a] bg-[rgba(255,255,255,0.05)] px-4 py-2 text-sm text-[#ddd] transition-colors hover:border-[#555]"
                >
                  Back to current scan
                </button>
              )}
              <span className="text-xs text-[#666]">Scan mode: {setup.scan_mode}</span>
            </div>

            {setup.messages.length > 0 && (
              <div className="space-y-1 rounded-lg border border-[#1f1f1f] bg-black px-3 py-2">
                {setup.messages.slice(-4).map((message) => (
                  <p
                    key={message.id}
                    className={`font-mono text-xs ${
                      message.level === "error" ? "text-red-400" : "text-[#888]"
                    }`}
                  >
                    {message.text}
                  </p>
                ))}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

function ErrorBanner({ message }: { message: string }) {
  return (
    <div className="flex items-start gap-2 rounded-lg border border-red-500/30 bg-red-500/5 px-3 py-2">
      <AlertCircle className="mt-0.5 h-4 w-4 flex-shrink-0 text-red-400" aria-hidden="true" />
      <p className="text-sm text-red-300">{message}</p>
    </div>
  );
}
