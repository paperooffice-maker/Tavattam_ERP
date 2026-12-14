import { useCallback, useEffect, useState } from "react";
import { CheckCircle2, Smartphone, ShieldCheck } from "lucide-react";
import { api } from "../lib/api";
import { Button, Card, ErrorNotice } from "./ui";

interface StagedMobileRelease {
  packageId: string;
  versionCode: number;
  versionName: string;
  checksum: string;
  sourceCommit: string;
  releaseEnvironment: string;
  sizeBytes?: number;
  stagedAt?: string;
  releaseNotes?: string;
}

interface PublishedMobileMetadata {
  packageId?: string;
  minVersionCode?: number;
  latestVersionCode?: number;
  latestVersionName?: string;
  checksum?: string;
  uploadedAt?: string;
}

interface StagedResponse {
  environment: string;
  packageId: string;
  minVersionCode: number;
  published: PublishedMobileMetadata | null;
  staged: StagedMobileRelease[];
}

export function MobileReleaseSection() {
  const [data, setData] = useState<StagedResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [success, setSuccess] = useState("");
  const [confirmedVersion, setConfirmedVersion] = useState<number | null>(null);
  const [enforceMin, setEnforceMin] = useState(false);
  const [notes, setNotes] = useState("");
  const [promoting, setPromoting] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const response = await api<StagedResponse>("/admin/mobile-release/staged");
      setData(response);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not load mobile release status.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const latestCode = Number(data?.published?.latestVersionCode ?? 0);
  const promotable = (data?.staged ?? []).filter((item) => item.versionCode > latestCode);

  async function handlePromote(release: StagedMobileRelease) {
    if (promoting || confirmedVersion !== release.versionCode) return;
    setPromoting(true);
    setError("");
    setSuccess("");
    try {
      const res = await api<{
        latestVersionCode: number;
        latestVersionName: string;
        minVersionCode: number;
      }>("/admin/mobile-release/promote", {
        method: "POST",
        body: JSON.stringify({
          versionCode: release.versionCode,
          versionName: release.versionName,
          sourceCommit: release.sourceCommit,
          checksum: release.checksum,
          environment: release.releaseEnvironment,
          physicalTestConfirmation: true,
          physicalTestNotes: notes.trim(),
          enforceMinimumVersion: enforceMin,
        }),
      });
      setSuccess(
        `Published v${res.latestVersionName} (code ${res.latestVersionCode}). Minimum supported version remains ${res.minVersionCode}.`
      );
      setConfirmedVersion(null);
      setEnforceMin(false);
      setNotes("");
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to publish staged APK.");
    } finally {
      setPromoting(false);
    }
  }

  return (
    <Card className="p-6 bg-white shadow-sm space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-start gap-3">
          <span className="flex h-10 w-10 items-center justify-center rounded-lg bg-[#345CF4]/10 text-[#345CF4] shrink-0">
            <Smartphone className="h-5 w-5" />
          </span>
          <div>
            <h2 className="text-base font-semibold text-stone-900">Mobile App Releases</h2>
            <p className="text-xs text-stone-500">
              Approve and publish staged Android APKs after physical-device verification.
            </p>
          </div>
        </div>
        <Button type="button" variant="secondary" onClick={() => void load()} disabled={loading || promoting}>
          Refresh
        </Button>
      </div>

      {error && <ErrorNotice message={error} />}
      {success && (
        <div role="status" className="flex items-center gap-2 rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs text-emerald-800">
          <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-600" />
          <span>{success}</span>
        </div>
      )}

      {loading && !data ? (
        <p className="text-xs text-stone-500">Loading mobile release status…</p>
      ) : data ? (
        <div className="space-y-4">
          <div className="grid grid-cols-1 gap-3 rounded-lg border border-stone-200 bg-stone-50 p-3 text-xs sm:grid-cols-4">
            <div>
              <span className="block text-stone-500">Environment</span>
              <span className="font-semibold text-stone-900">{data.environment}</span>
            </div>
            <div>
              <span className="block text-stone-500">Package ID</span>
              <span className="font-mono text-stone-900 break-all">{data.packageId}</span>
            </div>
            <div>
              <span className="block text-stone-500">Published Version</span>
              <span className="font-semibold text-stone-900">
                {data.published?.latestVersionName
                  ? `v${data.published.latestVersionName} (${data.published.latestVersionCode})`
                  : "v1.0.0 (initial)"}
              </span>
            </div>
            <div>
              <span className="block text-stone-500">Minimum Version Code</span>
              <span className="font-semibold text-stone-900">{data.minVersionCode}</span>
            </div>
          </div>

          {promotable.length === 0 ? (
            <p className="text-xs text-stone-500">No newer staged APK awaiting approval.</p>
          ) : (
            <div className="space-y-3">
              {promotable.map((release) => {
                const isConfirmed = confirmedVersion === release.versionCode;
                return (
                  <div key={release.versionCode} className="rounded-lg border border-stone-200 p-4 space-y-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div>
                        <p className="text-sm font-semibold text-stone-900">
                          Staged v{release.versionName} (code {release.versionCode})
                        </p>
                        <p className="text-xs text-stone-500">
                          Commit <span className="font-mono">{release.sourceCommit.slice(0, 12)}</span>
                          {release.sizeBytes ? ` · ${(release.sizeBytes / (1024 * 1024)).toFixed(2)} MB` : ""}
                        </p>
                      </div>
                      <a
                        href={`/api/mobile/download/${release.versionCode}`}
                        className="text-xs font-medium text-[#345CF4] hover:underline"
                      >
                        Download Staged APK
                      </a>
                    </div>

                    <div className="text-[11px] font-mono text-stone-600 break-all bg-stone-50 rounded px-2.5 py-1.5 border border-stone-200">
                      SHA-256: {release.checksum}
                    </div>

                    <label className="flex items-start gap-2 text-xs text-stone-800 cursor-pointer">
                      <input
                        type="checkbox"
                        className="mt-0.5"
                        checked={isConfirmed}
                        onChange={(e) => setConfirmedVersion(e.target.checked ? release.versionCode : null)}
                      />
                      <span>
                        I confirm this staged APK (v{release.versionName}, code {release.versionCode}) was installed and tested on a physical Android device.
                      </span>
                    </label>

                    <label className="flex items-start gap-2 text-xs text-stone-700 cursor-pointer">
                      <input
                        type="checkbox"
                        className="mt-0.5"
                        checked={enforceMin}
                        onChange={(e) => setEnforceMin(e.target.checked)}
                      />
                      <span>
                        Force mandatory update for all older app versions (raises minimum version code from {data.minVersionCode} to {release.versionCode})
                      </span>
                    </label>

                    <div>
                      <label htmlFor={`physical-notes-${release.versionCode}`} className="block text-xs font-medium text-stone-700 mb-1">
                        Physical Test Notes (optional)
                      </label>
                      <input
                        id={`physical-notes-${release.versionCode}`}
                        type="text"
                        value={notes}
                        onChange={(e) => setNotes(e.target.value)}
                        placeholder="Device model, Android version, verified flows"
                        className="w-full rounded-lg border border-stone-300 px-3 py-1.5 text-xs text-stone-900 focus:border-[#345CF4] focus:outline-none"
                      />
                    </div>

                    <div className="flex justify-end">
                      <Button
                        type="button"
                        disabled={!isConfirmed || promoting}
                        onClick={() => void handlePromote(release)}
                      >
                        <ShieldCheck className="h-4 w-4" />
                        {promoting ? "Publishing…" : `Approve & Publish v${release.versionName}`}
                      </Button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      ) : null}
    </Card>
  );
}
