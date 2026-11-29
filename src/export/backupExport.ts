import { Capacitor } from '@capacitor/core';
import { TawzeStorage } from '../native/tawzeStorage';
import { downloadBlob } from './deliver';

export type ExportOutcome = { kind: 'saved'; name: string } | { kind: 'downloaded' } | { kind: 'cancelled' };

/**
 * Manual export. Android: the system "Save as" screen (ACTION_CREATE_DOCUMENT) — the user picks folder/provider and the file name,
 * and the system decides what happens if a file with that name exists. There is NO fixed-path fallback: if the native screen is
 * unavailable the call fails instead of silently saving somewhere else. Cancelling is a normal outcome, not an error.
 * Browser (development only): a normal file download.
 */
export async function exportBackupAs(text: string, suggestedName: string): Promise<ExportOutcome> {
  if (Capacitor.isNativePlatform()) {
    const r = await TawzeStorage.exportFile({ name: suggestedName, text });
    return r.cancelled ? { kind: 'cancelled' } : { kind: 'saved', name: r.name || suggestedName };
  }
  downloadBlob(new Blob([text], { type: 'application/json' }), suggestedName);
  return { kind: 'downloaded' };
}
