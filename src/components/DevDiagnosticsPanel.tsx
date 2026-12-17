import { useState } from 'react';
import { ChevronDown, ChevronUp, RefreshCw } from 'lucide-react';
import type { PipelineDiagnostics, ScannerPipelineStatus } from '../types/study';
import { useSyncDiagnostics } from '../services/companion/syncDiagnostics';

interface DevDiagnosticsPanelProps {
  pipelineStatus: ScannerPipelineStatus;
  diagnostics: PipelineDiagnostics;
  onRefreshHealth: () => void;
}

/**
 * Development-only pipeline health & companion sync diagnostics inspector.
 * Never rendered when import.meta.env.DEV is false.
 */
export function DevDiagnosticsPanel({
  pipelineStatus,
  diagnostics,
  onRefreshHealth,
}: DevDiagnosticsPanelProps) {
  const [open, setOpen] = useState(false);
  const syncDiag = useSyncDiagnostics();

  if (!import.meta.env.DEV) {
    return null;
  }

  return (
    <div className="rounded-2xl border border-[#E5E7EB] bg-[#F7F8FA] overflow-hidden">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="w-full px-4 py-2.5 flex items-center justify-between text-xs font-medium text-[#52525B] hover:text-[#171717]"
      >
        <span>Dev Diagnostics (Pipeline &amp; Companion Sync)</span>
        {open ? (
          <ChevronUp className="w-4 h-4" aria-hidden="true" />
        ) : (
          <ChevronDown className="w-4 h-4" aria-hidden="true" />
        )}
      </button>

      {open && (
        <div className="px-4 pb-4 pt-2 border-t border-[#E5E7EB] bg-white space-y-3 text-xs">
          <div className="grid grid-cols-2 sm:grid-cols-3 gap-2 font-mono-tabular">
            <div className="p-2 rounded-lg bg-[#F7F8FA] border border-[#E5E7EB]">
              <p className="text-[10px] text-[#737373]">Pipeline Stage</p>
              <p className="font-medium text-[#171717] truncate">{pipelineStatus}</p>
            </div>
            <div className="p-2 rounded-lg bg-[#F7F8FA] border border-[#E5E7EB]">
              <p className="text-[10px] text-[#737373]">Camera / Frame</p>
              <p className="font-medium text-[#171717] truncate">
                {diagnostics.cameraState} ({diagnostics.videoResolution})
              </p>
            </div>
            <div className="p-2 rounded-lg bg-[#F7F8FA] border border-[#E5E7EB]">
              <p className="text-[10px] text-[#737373]">Scene Detector</p>
              <p className="font-medium text-[#171717]">
                {diagnostics.detectorState}
                {diagnostics.lastSceneDelta !== null
                  ? ` (Δ ${diagnostics.lastSceneDelta})`
                  : ''}
              </p>
            </div>
            <div className="p-2 rounded-lg bg-[#F7F8FA] border border-[#E5E7EB]">
              <p className="text-[10px] text-[#737373]">Last Crop &amp; Local OCR</p>
              <p className="font-medium text-[#171717] truncate">
                {diagnostics.lastCaptureSizeKb !== null
                  ? `${diagnostics.lastCaptureSizeKb} KB`
                  : 'No crop'}
                {diagnostics.lastOcrConfidence !== null
                  ? ` · OCR ${diagnostics.lastOcrConfidence}%`
                  : ''}
                {diagnostics.lastOcrDurationMs !== null
                  ? ` (${diagnostics.lastOcrDurationMs} ms)`
                  : ''}
              </p>
            </div>
            <div className="p-2 rounded-lg bg-[#F7F8FA] border border-[#E5E7EB]">
              <p className="text-[10px] text-[#737373]">Backend /api/health</p>
              <p className="font-medium text-[#171717]">
                {diagnostics.apiHealthOk === null
                  ? 'Unknown'
                  : diagnostics.apiHealthOk
                    ? diagnostics.apiConfigured
                      ? 'OK (Key Set)'
                      : 'OK (Key Missing)'
                    : 'Unreachable'}
              </p>
            </div>
            <div className="p-2 rounded-lg bg-[#F7F8FA] border border-[#E5E7EB]">
              <p className="text-[10px] text-[#737373]">Last AI Response</p>
              <p className="font-medium text-[#171717] truncate">
                {diagnostics.lastApiStatus}
                {diagnostics.lastApiDurationMs !== null
                  ? ` · ${diagnostics.lastApiDurationMs} ms`
                  : ''}
              </p>
            </div>
            <div className="p-2 rounded-lg bg-[#F7F8FA] border border-[#E5E7EB]">
              <p className="text-[10px] text-[#737373]">Sync Write</p>
              <p
                className={`font-medium truncate ${
                  syncDiag.writeState === 'succeeded'
                    ? 'text-[#16A34A]'
                    : syncDiag.writeState === 'failed'
                      ? 'text-rose-700'
                      : 'text-[#171717]'
                }`}
                title={syncDiag.writeDetail}
              >
                {syncDiag.writeState === 'succeeded'
                  ? `Succeeded (${syncDiag.writeCount})`
                  : syncDiag.writeState === 'failed'
                    ? 'Failed'
                    : syncDiag.writeDetail}
              </p>
            </div>
            <div className="p-2 rounded-lg bg-[#F7F8FA] border border-[#E5E7EB]">
              <p className="text-[10px] text-[#737373]">Sync Subscription</p>
              <p
                className={`font-medium truncate ${
                  syncDiag.subscriptionState === 'established' ? 'text-[#16A34A]' : 'text-[#171717]'
                }`}
              >
                {syncDiag.subscriptionState === 'established'
                  ? 'Established'
                  : syncDiag.subscriptionDetail}
              </p>
            </div>
            <div className="p-2 rounded-lg bg-[#F7F8FA] border border-[#E5E7EB]">
              <p className="text-[10px] text-[#737373]">Reconnection</p>
              <p className="font-medium text-[#171717] truncate">{syncDiag.reconnectionState}</p>
            </div>
          </div>

          <div className="flex justify-end">
            <button
              type="button"
              onClick={onRefreshHealth}
              className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg border border-[#E5E7EB] bg-[#F7F8FA] hover:bg-[#EFEFF2] text-[11px] font-medium text-[#171717]"
            >
              <RefreshCw className="w-3 h-3" aria-hidden="true" />
              Check Backend Health
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
