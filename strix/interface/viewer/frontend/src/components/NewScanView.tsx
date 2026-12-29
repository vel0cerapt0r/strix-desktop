import { useCallback, useState } from "react";
import { AlertCircle, FolderOpen, Plus, Rocket, X } from "lucide-react";
import {
  addSetupTarget,
  confirmSetupMount,
  removeSetupTarget,
  setSetupInstruction,
  setSetupModel,
  startSetupScan,
  type SetupState,
} from "@/data/serverSource";

/**
 * Desktop start screen: the local equivalent of the terminal UI's setup view.
 * It reads its state from GET /api/setup and sends setup.* commands through
 * POST /api/setup/*. The parent polls /api/setup, so the target list and the
 * pending-mount prompt update from the server, not from local guesses.
 */
export default function NewScanView({
  setup,
  onRefresh,
}: {
  setup: SetupState;
  onRefresh: () => Promise<void> | void;
}) {
  const [targetInput, setTargetInput] = useState("");
  const [instruction, setInstruction] = useState(setup.instruction);
  const [model, setModel] = useState(setup.model);
  const [busy, setBusy] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const errorText = formError ?? setup.error;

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

  const handleAddTarget = useCallback(async () => {
    const target = targetInput.trim();
    if (!target || busy) return;
    setBusy(true);
    const ok = await run(() => addSetupTarget(target));
    if (ok) setTargetInput("");
    setBusy(false);
  }, [busy, run, targetInput]);

  const handleRemoveTarget = useCallback(
    async (target: string) => {
      if (busy) return;
      setBusy(true);
      await run(() => removeSetupTarget(target));
      setBusy(false);
    },
    [busy, run]
  );

  const handleStart = useCallback(async () => {
    if (busy) return;
    const pendingTarget = targetInput.trim();
    const hasTargets = setup.targets.length > 0 || pendingTarget.length > 0;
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
    setBusy(true);
    setFormError(null);
    try {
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
    } finally {
      setBusy(false);
    }
  }, [busy, instruction, model, onRefresh, setup.instruction, setup.model, setup.targets, targetInput]);

  const handleMount = useCallback(
    async (approved: boolean) => {
      if (busy) return;
      setBusy(true);
      await run(() => confirmSetupMount(approved));
      setBusy(false);
    },
    [busy, run]
  );

  const noTargets = setup.targets.length === 0;
  // A target typed but not added yet is sent with Start, so the folder is only
  // used as a workspace when neither a listed target nor a pending one exists.
  const willUseFolder = noTargets && targetInput.trim().length === 0;

  return (
    <div className="min-h-screen bg-black text-white">
      <div className="mx-auto max-w-2xl px-4 py-10 sm:py-16 space-y-6">
        <div className="flex items-center gap-2">
          <img src="./logo.png" alt="Strix" className="w-10 h-8 object-cover" />
          <span className="text-base font-medium tracking-tight text-white">Strix</span>
          <span className="flex h-5 items-center rounded bg-[rgba(255,255,255,0.08)] px-2 text-[11px] font-medium text-[#888]">
            Desktop
          </span>
        </div>

        <div>
          <h1 className="text-2xl font-semibold text-white">New scan</h1>
          <p className="mt-1 text-sm text-[#888]">
            Choose a target, tell Strix what to look for, and pick the model. No terminal needed.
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
                  onClick={() => void handleAddTarget()}
                  disabled={busy || targetInput.trim().length === 0}
                  className="inline-flex flex-shrink-0 items-center gap-1.5 rounded-lg border border-[#3a3a3a] bg-[rgba(255,255,255,0.05)] px-3 py-2 text-sm text-white transition-colors hover:border-[#555] disabled:opacity-40"
                >
                  <Plus className="h-4 w-4" aria-hidden="true" />
                  Add
                </button>
              </div>
              {setup.targets.length > 0 && (
                <ul className="flex flex-wrap gap-2 pt-1">
                  {setup.targets.map((target) => (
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
              {noTargets && (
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
                list="new-scan-model-options"
                placeholder="provider/model"
                spellCheck={false}
                className="w-full rounded-lg border border-[#2a2a2a] bg-black px-3 py-2 font-mono text-sm text-white placeholder-[#555] outline-none focus:border-[#555]"
              />
              <datalist id="new-scan-model-options">
                {setup.model_options.map((name) => (
                  <option key={name} value={name} />
                ))}
              </datalist>
              <p className="text-xs text-[#666]">
                Saved to your Strix config for later scans. The API key stays as configured.
              </p>
            </section>

            <div className="flex flex-wrap items-center gap-3 pt-1">
              <button
                onClick={() => void handleStart()}
                disabled={busy}
                className="inline-flex items-center gap-1.5 rounded-lg bg-white px-4 py-2 text-sm font-semibold text-black transition-opacity hover:opacity-90 disabled:opacity-50"
              >
                <Rocket className="h-4 w-4" aria-hidden="true" />
                {busy ? "Starting…" : willUseFolder ? "Continue" : "Start scan"}
              </button>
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
