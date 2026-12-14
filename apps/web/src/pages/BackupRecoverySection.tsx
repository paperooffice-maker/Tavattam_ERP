import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import { ChevronLeft, ChevronRight, Download, Eye, HardDrive, Plus, RotateCcw, RotateCw, Trash2 } from "lucide-react";
import { backupPageSize, defaultBackupSettings, type BackupSettings, restoreConfirmationText, type BackupIndex, type BackupProgress, type BackupRecord, type BackupRestoreRecord } from "@tavattam/shared";
import { Button, Card, Dialog, Dropdown, ErrorNotice, Input } from "../components/ui";
import { API_URL, ApiClientError, api } from "../lib/api";
import { cn } from "../lib/utils";

const path = "/admin/backups";
const number = new Intl.NumberFormat("en-IN");
const timestamp = new Intl.DateTimeFormat("en-IN", { dateStyle: "medium", timeStyle: "short", timeZone: "Asia/Kolkata" });
const tabs = ["Backups", "Settings"] as const;
const typeLabels: Record<BackupRecord["type"], string> = {
  MANUAL: "Manual", AUTOMATIC: "Automatic", PRE_RESET: "Pre-reset", PRE_RESTORE: "Pre-restore", PRE_UPDATE: "Pre-update",
};
const statuses = {
  IN_PROGRESS: ["In Progress", "bg-blue-50 text-blue-800"],
  VERIFIED: ["Verified", "bg-emerald-50 text-emerald-800"],
  FAILED: ["Failed", "bg-red-50 text-red-800"],
  DELETING: ["Deleting", "bg-amber-50 text-amber-800"],
} as const;
const phases = {
  DATABASE: ["Capturing database", "tables"],
  FILES: ["Copying attachments", "attachments"],
  VERIFY_SOURCE: ["Checking source attachments", "attachments"],
  VERIFY_ARTIFACTS: ["Verifying backup checksums", "parts"],
} as const;
const restorePhases: Record<BackupRestoreRecord["phase"], string> = {
  DRAINING: "Waiting for current workspace requests to finish",
  PRE_BACKUP: "Creating and verifying your pre-restore backup",
  FILES: "Checking and staging the backup attachments",
  ROWS: "Checking and staging database records",
  APPLY: "Replacing workspace data",
  APPLIED: "Checking database integrity and attachment availability",
  COMPLETE: "Workspace restored",
  FAILED: "Restore failed",
};

function formatDate(value: string | null) {
  if (!value) return "—";
  const iso = /Z$|[+-]\d{2}:\d{2}$/.test(value) ? value : `${value.replace(" ", "T")}Z`;
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? "—" : timestamp.format(date);
}

function formatSize(bytes: number) {
  if (bytes < 1024) return `${number.format(bytes)} B`;
  if (bytes < 1024 ** 2) return `${number.format(Math.round(bytes / 102.4) / 10)} KB`;
  if (bytes < 1024 ** 3) return `${number.format(Math.round(bytes / 1024 ** 2 * 10) / 10)} MB`;
  return `${number.format(Math.round(bytes / 1024 ** 3 * 10) / 10)} GB`;
}

function StatusPill({ status }: { status: BackupRecord["status"] }) {
  const [label, colors] = statuses[status];
  return <span className={cn("inline-flex whitespace-nowrap rounded-full px-2.5 py-1 text-xs font-semibold", colors)}>{label}</span>;
}

function ProgressLine({ progress }: { progress: BackupProgress }) {
  const [label, units] = phases[progress.phase];
  return <div className="space-y-1.5">
    <p className="text-sm font-medium text-blue-900" role="status">
      {label}{progress.total > 0 && ` · ${number.format(progress.completed)} of ${number.format(progress.total)} ${units}`}
    </p>
    {progress.total > 0 && <progress aria-label={label} max={progress.total} value={progress.completed}
      className="h-2 w-full accent-blue-600" />}
  </div>;
}

function BackupSettingsForm({ index }: { index?: BackupIndex }) {
  const [settings, setSettings] = useState<BackupSettings>();
  const [saved, setSaved] = useState<BackupSettings>();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const formId = useId();
  const configured = index?.lifecycleConfigured;
  useEffect(() => {
    if (!configured) return;
    const controller = new AbortController();
    void api<BackupSettings>(`${path}/settings`, { signal: controller.signal }).then(data => {
      setSaved(data);
      setSettings(data);
    }).catch((failure: unknown) => {
      if (!controller.signal.aborted) setError(failure instanceof Error ? failure.message : "Could not load backup settings.");
    });
    return () => controller.abort();
  }, [configured]);

  async function save() {
    if (!settings || saving) return;
    setSaving(true);
    setError("");
    setNotice("");
    try {
      const result = await api<BackupSettings>(`${path}/settings`, { method: "PUT", body: JSON.stringify(settings) });
      setSaved(result);
      setSettings(result);
      setNotice("Backup settings saved.");
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Could not save backup settings.");
    } finally {
      setSaving(false);
    }
  }

  const fieldLabel = "grid gap-1.5 text-sm font-medium text-slate-700";
  return <Card className="space-y-4 p-4">
    <p className="text-sm text-slate-600">{index ? index.privateStorageConfigured ? "Dedicated private storage connected" :
      "Private backup storage is unavailable." : "Checking backup storage…"}</p>
    {configured === false && <ErrorNotice message="Backup scheduling and deletion require migration 0110." />}
    {error && <ErrorNotice message={error} />}
    {notice && <p className="text-sm text-emerald-800" role="status">{notice}</p>}
    {configured && !settings && !error && <p role="status" className="text-sm text-slate-600">Loading backup settings…</p>}
    {settings && <form className="space-y-4" onSubmit={event => { event.preventDefault(); void save(); }}>
      <label className="flex items-center gap-2 text-sm font-semibold text-slate-900">
        <input type="checkbox" checked={settings.enabled} disabled={saving || (!settings.enabled && !index?.privateStorageConfigured)}
          className="size-4 accent-blue-600" onChange={event => setSettings({ ...settings, enabled: event.target.checked })} />
        Automatic Backup
      </label>
      <div className="grid gap-3 sm:grid-cols-2">
        <div className={fieldLabel}>
          <label htmlFor={`${formId}-frequency`}>Frequency</label>
          <Dropdown id={`${formId}-frequency`} ariaLabel="Frequency" disabled={saving} value={settings.frequency}
            options={[{ value: "DAILY", label: "Daily" }, { value: "WEEKLY", label: "Weekly · Monday" },
              { value: "MONTHLY", label: "Monthly · 1st day" }]}
            onChange={value => setSettings({ ...settings, frequency: value as BackupSettings["frequency"] })} />
        </div>
        <label className={fieldLabel}>Backup time
          <Input type="time" required disabled={saving} value={settings.time} onChange={event => setSettings({ ...settings, time: event.target.value })} />
        </label>
        <label className={fieldLabel}>Company timezone
          <Input required disabled={saving} value={settings.timeZone} placeholder={defaultBackupSettings.timeZone} maxLength={100}
            onChange={event => setSettings({ ...settings, timeZone: event.target.value })} />
        </label>
        <div className={fieldLabel}>
          <label htmlFor={`${formId}-retention`}>Retention</label>
          <Dropdown id={`${formId}-retention`} ariaLabel="Retention" disabled={saving} value={String(settings.retentionDays)}
            options={[7, 30, 90].map(days => ({ value: String(days), label: `${days} days` }))}
            onChange={value => setSettings({ ...settings, retentionDays: Number(value) as BackupSettings["retentionDays"] })} />
        </div>
      </div>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-xs text-slate-600">Retention applies to manual and automatic backups. Recovery safeguards stay protected.</p>
        <Button type="submit" disabled={saving || JSON.stringify(saved) === JSON.stringify(settings)}>{saving ? "Saving…" : "Save Settings"}</Button>
      </div>
    </form>}
  </Card>;
}

export function BackupRecoverySection() {
  const tabId = useId();
  const [tab, setTab] = useState<(typeof tabs)[number]>("Backups");
  const [page, setPage] = useState(1);
  const [index, setIndex] = useState<BackupIndex>();
  const [refresh, setRefresh] = useState(0);
  const [listError, setListError] = useState("");
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [current, setCurrent] = useState<BackupRecord>();
  const [details, setDetails] = useState<BackupRecord>();
  const [detailError, setDetailError] = useState("");
  const [deleteTarget, setDeleteTarget] = useState<BackupRecord>();
  const [deleteError, setDeleteError] = useState("");
  const [deleting, setDeleting] = useState(false);
  const [restoreTarget, setRestoreTarget] = useState<BackupRecord>();
  const [restore, setRestore] = useState<BackupRestoreRecord>();
  const [password, setPassword] = useState("");
  const [confirmation, setConfirmation] = useState("");
  const [restoring, setRestoring] = useState(false);
  const restoreOperation = useRef<AbortController | null>(null);
  const operation = useRef<AbortController | null>(null);
  const detailRequest = useRef<AbortController | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    void api<BackupIndex>(`${path}?page=${page}`, { signal: controller.signal }).then(data => {
      if (!controller.signal.aborted) {
        const lastPage = Math.max(1, Math.ceil(data.total / backupPageSize));
        if (page > lastPage) setPage(lastPage);
        else setIndex(data);
        setListError("");
      }
    }).catch((failure: unknown) => {
      if (!controller.signal.aborted) setListError(failure instanceof Error ? failure.message : "Could not load backup history.");
    });
    return () => controller.abort();
  }, [page, refresh]);

  useEffect(() => () => {
    operation.current?.abort();
    detailRequest.current?.abort();
    restoreOperation.current?.abort();
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void api<{ restore: BackupRestoreRecord | null }>(`${path}/restore/active`, { signal: controller.signal }).then(data => {
      if (!controller.signal.aborted && data.restore) setRestore(data.restore);
    }).catch(() => { /* The backup index supplies feature availability. */ });
    return () => controller.abort();
  }, []);

  function changeTab(event: KeyboardEvent, index: number) {
    const next = event.key === "Home" ? 0 : event.key === "End" ? tabs.length - 1 :
      ["ArrowLeft", "ArrowRight"].includes(event.key) ? (index + 1) % tabs.length : undefined;
    if (next === undefined) return;
    event.preventDefault();
    setTab(tabs[next]!);
    document.getElementById(`${tabId}-${tabs[next]}`)?.focus();
  }

  async function process(existing?: BackupRecord) {
    if (operation.current) return;
    const controller = new AbortController();
    operation.current = controller;
    const { signal } = controller;
    setBusy(true);
    setMessage("");
    setError("");
    let record = existing;
    try {
      if (!record) {
        setCurrent(undefined);
        record = await api<BackupRecord>(path, { method: "POST", body: JSON.stringify({ type: "MANUAL" }), signal });
        if (signal.aborted) return;
        setPage(1);
        setRefresh(value => value + 1);
      }
      setCurrent(record);
      let conflicts = 0;
      while (record.status === "IN_PROGRESS" && !signal.aborted) {
        try {
          record = await api<BackupRecord>(`${path}/${encodeURIComponent(record.id)}/advance`, { method: "POST", signal });
          conflicts = 0;
        } catch (failure) {
          if (!(failure instanceof ApiClientError && failure.code === "BACKUP_STEP_CONCURRENT") || conflicts++ >= 3) throw failure;
          await new Promise(resolve => window.setTimeout(resolve, 350));
        }
        if (!signal.aborted) setCurrent(record);
      }
      if (signal.aborted) return;
      if (record.status === "VERIFIED") setMessage("Backup verified.");
      if (record.status === "FAILED") setError(record.reason ?? "Backup verification failed.");
    } catch (failure) {
      if (!signal.aborted) {
        const reason = failure instanceof Error ? failure.message : "The backup request could not be completed.";
        setError(record ? `${reason} Use Resume Backup to continue.` : reason);
      }
    } finally {
      if (!signal.aborted) {
        operation.current = null;
        setBusy(false);
        setRefresh(value => value + 1);
      }
    }
  }

  async function processRestore(target?: BackupRecord) {
    if (restoreOperation.current) return;
    const controller = new AbortController();
    restoreOperation.current = controller;
    const { signal } = controller;
    setRestoring(true);
    setError("");
    setMessage("");
    let job = restore;
    try {
      if (target) {
        job = await api<BackupRestoreRecord>(`${path}/restore/start`, {
          method: "POST", body: JSON.stringify({ backupId: target.id, password, confirmation }), signal,
        });
        if (signal.aborted) return;
        setPassword("");
        setConfirmation("");
        setRestoreTarget(undefined);
        setRestore(job);
      }
      while (job && job.phase !== "COMPLETE" && job.phase !== "FAILED" && !signal.aborted) {
        const next = await api<BackupRestoreRecord>(`${path}/restore/${encodeURIComponent(job.id)}/advance`, { method: "POST", signal });
        if (next.phase === "DRAINING") await new Promise(resolve => window.setTimeout(resolve, 500));
        job = next;
        if (!signal.aborted) setRestore(job);
      }
      if (signal.aborted || !job) return;
      if (job.phase === "COMPLETE") setMessage("Workspace restored and verified.");
      if (job.phase === "FAILED") setError(job.reason ?? "Restore failed.");
    } catch (failure) {
      if (!signal.aborted) {
        const reason = failure instanceof Error ? failure.message : "The restore request could not be completed.";
        setError(reason);
        if (target) {
          // A lost response may still have created the durable restore job.
          const active = await api<{ restore: BackupRestoreRecord | null }>(`${path}/restore/active`, { signal }).catch(() => null);
          if (active?.restore && !signal.aborted) {
            setRestore(active.restore);
            setRestoreTarget(undefined);
          }
        }
      }
    } finally {
      if (!signal.aborted) {
        restoreOperation.current = null;
        setRestoring(false);
        setPassword("");
        setRefresh(value => value + 1);
      }
    }
  }

  function closeRestore() {
    if (restoring) return;
    setRestoreTarget(undefined);
    setPassword("");
    setConfirmation("");
    setError("");
  }

  async function cancelRestore() {
    if (!restore || restoreOperation.current) return;
    const controller = new AbortController();
    restoreOperation.current = controller;
    setRestoring(true);
    setError("");
    try {
      const state = await api<BackupRestoreRecord>(`${path}/restore/${encodeURIComponent(restore.id)}/cancel`,
        { method: "POST", signal: controller.signal });
      if (!controller.signal.aborted) {
        setRestore(state);
        setMessage("Restore cancelled before replacing workspace data.");
        setRefresh(value => value + 1);
      }
    } catch (failure) {
      if (!controller.signal.aborted) setError(failure instanceof Error ? failure.message : "Could not cancel restoration.");
    } finally {
      if (!controller.signal.aborted) {
        restoreOperation.current = null;
        setRestoring(false);
      }
    }
  }

  async function confirmDelete(record: BackupRecord) {
    if (deleting) return;
    setDeleting(true);
    setDeleteError("");
    setMessage("");
    try {
      const result = await api<{ deleted: boolean }>(`${path}/${encodeURIComponent(record.id)}/delete`, { method: "POST" });
      setDeleteTarget(undefined);
      setMessage(result.deleted ? "Backup deleted." : "Backup storage cleanup is in progress.");
    } catch (failure) {
      setDeleteError(failure instanceof Error ? failure.message : "Could not delete the backup.");
    } finally {
      setDeleting(false);
      setRefresh(value => value + 1);
    }
  }

  function closeDetails() {
    detailRequest.current?.abort();
    setDetails(undefined);
  }

  function viewDetails(record: BackupRecord) {
    detailRequest.current?.abort();
    setDetailError("");
    setDetails(record);
    if (record.status !== "IN_PROGRESS" && record.status !== "DELETING") return;
    const controller = new AbortController();
    detailRequest.current = controller;
    void api<BackupRecord>(`${path}/${encodeURIComponent(record.id)}`, { signal: controller.signal }).then(data => {
      if (!controller.signal.aborted) setDetails(data);
    }).catch((failure: unknown) => {
      if (!controller.signal.aborted) setDetailError(failure instanceof Error ? failure.message : "Could not load backup details.");
    });
  }

  const hasPendingLifecycle = index?.items.some(row => row.status === "DELETING" || (row.status === "IN_PROGRESS" && row.type === "AUTOMATIC"));
  useEffect(() => {
    if (tab !== "Backups" || !index?.lifecycleConfigured) return;
    const timer = window.setInterval(() => setRefresh(value => value + 1), hasPendingLifecycle ? 15_000 : 30_000);
    return () => window.clearInterval(timer);
  }, [tab, hasPendingLifecycle, index?.lifecycleConfigured]);

  const rows = index?.items.map(row => row.status === "IN_PROGRESS" && current?.id === row.id ? current : row) ?? [];
  const pageCount = Math.max(1, Math.ceil((index?.total ?? 0) / backupPageSize));
  const selected = details?.status === "IN_PROGRESS" && details.id === current?.id ? current : details;
  const activeRestore = restore && restore.phase !== "COMPLETE" && restore.phase !== "FAILED" ? restore : undefined;
  const summaries = [
    { label: "Total Backups", value: index ? number.format(index.total) : "—" },
    { label: "Storage Used", value: index ? formatSize(index.verifiedBytes) : "—", note: "Verified backups" },
    { label: "Last Backup", value: formatDate(index?.lastVerifiedAt ?? null), note: "Last verified · IST" },
  ];

  return <section className="space-y-4" aria-label="Backup & Recovery">
    <div className="flex flex-wrap items-center justify-between gap-3">
      <h2 className="text-lg font-semibold text-slate-900">Backup &amp; Recovery</h2>
      {tab === "Backups" && <Button type="button" className="h-9" onClick={() => void process()}
        disabled={busy || restoring || Boolean(activeRestore) || index?.privateStorageConfigured !== true}>
        <Plus size={16} aria-hidden /> Create Backup
      </Button>}
    </div>
    <div role="tablist" aria-label="Backup & Recovery tabs" className="flex gap-1 border-b border-slate-200">
      {tabs.map((name, i) => <button key={name} id={`${tabId}-${name}`} type="button" role="tab"
        aria-controls={`${tabId}-panel`} aria-selected={name === tab} tabIndex={name === tab ? 0 : -1}
        onClick={() => setTab(name)} onKeyDown={event => changeTab(event, i)}
        className={cn("rounded-t-lg border-b-2 px-4 py-2 text-sm font-semibold focus-visible:ring-2 focus-visible:ring-blue-600",
          name === tab ? "border-blue-600 bg-blue-50 text-blue-800" : "border-transparent text-slate-600 hover:bg-slate-50")}>
        {name}
      </button>)}
    </div>
    <div role="tabpanel" id={`${tabId}-panel`} aria-labelledby={`${tabId}-${tab}`} className="space-y-4">
      {listError && <div className="space-y-2"><ErrorNotice message={listError} />
        <Button type="button" variant="secondary" onClick={() => setRefresh(value => value + 1)}>Retry loading</Button></div>}
      {tab === "Backups" ? <>
        <dl className="grid gap-2 sm:grid-cols-3">
          {summaries.map(({ label, value, note }) => <Card key={label} className="px-3 py-2.5">
            <dt className="text-xs font-medium text-slate-600">{label}</dt>
            <dd className="mt-1 text-base font-semibold tabular-nums text-slate-900">{value}</dd>
            {note && <dd className="mt-0.5 text-xs text-slate-500">{note}</dd>}
          </Card>)}
        </dl>
        {index?.privateStorageConfigured === false && <ErrorNotice message="Private backup storage is unavailable." />}
        {busy && current?.progress && <Card className="border-blue-100 bg-blue-50/50 px-3 py-2.5"><ProgressLine progress={current.progress} /></Card>}
        {busy && !current && <p className="text-sm text-slate-600" role="status">Starting backup…</p>}
        {activeRestore && <Card className="flex flex-wrap items-center justify-between gap-3 border-amber-200 bg-amber-50 p-3">
          <div role="status">
            <p className="font-semibold text-amber-950">Workspace in maintenance mode</p>
            <p className="text-sm text-amber-900">{restorePhases[activeRestore.phase]}</p>
          </div>
          {!restoring && <div className="flex flex-wrap gap-2">
            {activeRestore.phase !== "APPLIED" && <Button type="button" variant="secondary" onClick={() => void cancelRestore()}>Cancel Restore</Button>}
            <Button type="button" variant="secondary" onClick={() => void processRestore()}>Resume Restore</Button>
          </div>}
        </Card>}
        {message && <p className="rounded-lg bg-emerald-50 p-3 text-sm text-emerald-900" role="status">{message}</p>}
        {error && <ErrorNotice message={error} />}
        {!index && !listError ? <p className="text-sm text-slate-600" role="status">Loading backups…</p> : index && rows.length === 0 ? (
          <Card className="flex flex-col items-center gap-2 py-9 text-center">
            <HardDrive size={22} className="text-blue-600" aria-hidden />
            <p className="text-sm font-semibold text-slate-800">No backups yet</p>
          </Card>
        ) : rows.length > 0 && <div className="overflow-x-auto rounded-xl border border-slate-200">
          <table aria-label="Backup history" className="w-full min-w-[34rem] text-left text-sm">
            <thead className="bg-blue-50/60 text-xs text-slate-700">
              <tr>{["Date & Time", "Backup Type", "Size", "Status", "Actions"].map(label =>
                <th scope="col" key={label} className="px-3 py-2.5 font-semibold">{label}</th>)}</tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {rows.map(record => <tr key={record.id} className="hover:bg-slate-50/70">
                <td className="whitespace-nowrap px-3 py-2">{formatDate(record.createdAt)}</td>
                <td className="whitespace-nowrap px-3 py-2">{typeLabels[record.type]}</td>
                <td className="whitespace-nowrap px-3 py-2 tabular-nums">{record.sizeBytes ? formatSize(record.sizeBytes) : "—"}</td>
                <td className="px-3 py-2"><StatusPill status={record.status} /></td>
                <td className="px-3 py-2">
                  <div className="flex flex-nowrap items-center gap-1.5">
                    <Button type="button" variant="secondary" title="View Details" aria-label="View Details"
                      className="size-8 shrink-0 p-0 text-blue-700" onClick={() => viewDetails(record)}><Eye size={15} aria-hidden /></Button>
                    {record.status === "VERIFIED" && record.portable && !activeRestore ? (
                      <a title="Download Backup" aria-label="Download Backup"
                        href={`${API_URL}/api${path}/${encodeURIComponent(record.id)}/download`}
                        className="grid size-8 shrink-0 place-items-center rounded-xl border border-slate-200 text-blue-700 hover:bg-blue-50 focus-visible:ring-2 focus-visible:ring-blue-600">
                        <Download size={15} aria-hidden />
                      </a>
                    ) : (
                      <Button type="button" variant="secondary" title="Download Backup" aria-label="Download Backup"
                        disabled className="size-8 shrink-0 p-0"><Download size={15} aria-hidden /></Button>
                    )}
                    <Button type="button" variant="secondary" title={index?.restoreConfigured ? "Restore Backup" : "Restore Backup requires migration 0109"}
                      aria-label="Restore Backup" className="size-8 shrink-0 p-0 text-blue-700"
                      disabled={record.status !== "VERIFIED" || !record.portable || !index?.restoreConfigured || busy || restoring || Boolean(activeRestore)}
                      onClick={() => { setError(""); setPassword(""); setConfirmation(""); setRestoreTarget(record); }}>
                      <RotateCcw size={15} aria-hidden />
                    </Button>
                    {index?.lifecycleConfigured && <Button type="button" variant="secondary"
                      title={record.status === "DELETING" ? "Resume Backup Deletion" : "Delete Backup"}
                      aria-label={record.status === "DELETING" ? "Resume Backup Deletion" : "Delete Backup"}
                      disabled={record.status === "IN_PROGRESS" || (record.status === "VERIFIED" && !record.portable) ||
                        !index.privateStorageConfigured || Boolean(activeRestore) || restoring || busy || deleting}
                      className="size-8 shrink-0 p-0 text-red-700"
                      onClick={() => { setDeleteError(""); setDeleteTarget(record); }}><Trash2 size={15} aria-hidden /></Button>}
                    {record.status === "IN_PROGRESS" && <Button type="button" variant="secondary" disabled={busy || restoring || Boolean(activeRestore) || !index?.privateStorageConfigured}
                      title="Resume Backup" aria-label="Resume Backup" className="size-8 shrink-0 p-0 text-blue-700"
                      onClick={() => void process(record)}><RotateCw size={14} aria-hidden /></Button>}
                  </div>
                </td>
              </tr>)}
            </tbody>
          </table>
        </div>}
        {pageCount > 1 && <div className="flex items-center justify-end gap-2 text-sm text-slate-600">
          <Button type="button" variant="secondary" aria-label="Previous history page" className="size-8 p-0"
            disabled={page <= 1} onClick={() => setPage(value => value - 1)}><ChevronLeft size={16} aria-hidden /></Button>
          <span>Page {page} of {pageCount}</span>
          <Button type="button" variant="secondary" aria-label="Next history page" className="size-8 p-0"
            disabled={page >= pageCount} onClick={() => setPage(value => value + 1)}><ChevronRight size={16} aria-hidden /></Button>
        </div>}
      </> : <BackupSettingsForm index={index} />}
    </div>
    <Dialog title="Backup Details" open={Boolean(selected)} onClose={closeDetails} className="max-w-md">
      {selected && <div className="space-y-4">
        {detailError && <ErrorNotice message={detailError} />}
        <dl className="grid grid-cols-2 gap-x-3 gap-y-4">
          {[
            ["Created (IST)", formatDate(selected.createdAt)],
            ["Backup type", typeLabels[selected.type]],
            ["Database records", selected.recordCount == null ? "—" : number.format(selected.recordCount)],
            ["Attachments", selected.attachmentCount == null ? "—" : number.format(selected.attachmentCount)],
            ["Total size", selected.sizeBytes ? formatSize(selected.sizeBytes) : "—"],
            ["Schema version", selected.schemaVersion ?? "—"],
            ["Verification status", <StatusPill status={selected.status} />],
          ].map(([label, value]) => <div key={String(label)} className="min-w-0">
            <dt className="text-xs font-medium text-slate-600">{label}</dt>
            <dd className="mt-1 break-words text-sm font-semibold text-slate-900">{value}</dd>
          </div>)}
        </dl>
        {selected.progress && <ProgressLine progress={selected.progress} />}
        {selected.reason && <ErrorNotice message={selected.reason} />}
        <div className="flex justify-end"><Button type="button" variant="secondary" onClick={closeDetails}>Done</Button></div>
      </div>}
    </Dialog>
    <Dialog title={deleteTarget?.status === "DELETING" ? "Resume Backup Deletion" : "Delete Backup"} open={Boolean(deleteTarget)}
      onClose={() => { if (!deleting) setDeleteTarget(undefined); }} className="max-w-md">
      {deleteTarget && <div className="space-y-4">
        <p className="text-sm text-slate-700">{typeLabels[deleteTarget.type]} backup from {formatDate(deleteTarget.createdAt)} IST.</p>
        <p className="text-sm text-slate-700">This permanently removes the recovery package from private storage.</p>
        {deleteError && <ErrorNotice message={deleteError} />}
        <div className="flex justify-end gap-2">
          <Button type="button" variant="secondary" disabled={deleting} onClick={() => setDeleteTarget(undefined)}>Cancel</Button>
          <Button type="button" variant="danger" disabled={deleting} onClick={() => void confirmDelete(deleteTarget)}>
            {deleting ? "Cleaning up…" : deleteTarget.status === "DELETING" ? "Resume Cleanup" : "Delete Backup"}
          </Button>
        </div>
      </div>}
    </Dialog>
    <Dialog title="Restore Backup" open={Boolean(restoreTarget)} onClose={closeRestore} className="max-w-md">
      {restoreTarget && <form className="space-y-4" onSubmit={event => {
        event.preventDefault();
        if (password && confirmation === restoreConfirmationText) void processRestore(restoreTarget);
      }}>
        <div className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-950">
          <p className="font-semibold">{formatDate(restoreTarget.createdAt)} IST</p>
          <p className="mt-1">Restoring this backup replaces newer operational data. The workspace will enter maintenance mode while a pre-restore backup is verified and the selected backup is restored.</p>
        </div>
        {error && <ErrorNotice message={error} />}
        <label className="block space-y-1 text-sm font-medium">
          <span>Current password</span>
          <Input type="password" autoComplete="current-password" value={password} required maxLength={128} disabled={restoring}
            onChange={event => setPassword(event.target.value)} />
        </label>
        <label className="block space-y-1 text-sm font-medium">
          <span>Type {restoreConfirmationText}</span>
          <Input autoComplete="off" value={confirmation} required disabled={restoring} onChange={event => setConfirmation(event.target.value)} />
        </label>
        <div className="flex justify-end gap-2">
          <Button type="button" variant="secondary" onClick={closeRestore} disabled={restoring}>Cancel</Button>
          <Button type="submit" variant="danger" disabled={restoring || !password || confirmation !== restoreConfirmationText}>
            {restoring ? "Starting restore…" : "Confirm Restore"}
          </Button>
        </div>
      </form>}
    </Dialog>
  </section>;
}
