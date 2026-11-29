import { readFileSync } from 'node:fs';
import { describe, it, expect } from 'vitest';
import { parseAutoName, AUTO_FOLDER_LABEL } from '../src/services/autoBackup';

/**
 * These cannot run Android code. They pin the facts of the native sources that the JS side and the user's requirements rely on, so a
 * careless edit is caught in CI. They are NOT a substitute for testing on a device (see docs/BACKUP.md, "Device test checklist").
 */
const java = readFileSync('android/app/src/main/java/com/tawze3/app/TawzeStoragePlugin.java', 'utf8');
const manifest = readFileSync('android/app/src/main/AndroidManifest.xml', 'utf8');
const main = readFileSync('android/app/src/main/java/com/tawze3/app/MainActivity.java', 'utf8');

describe('Android native contract', () => {
  it('requests no storage permission at all (Storage Access Framework only)', () => {
    expect(manifest).not.toMatch(/READ_EXTERNAL_STORAGE|WRITE_EXTERNAL_STORAGE|MANAGE_EXTERNAL_STORAGE|READ_MEDIA/);
    expect(manifest).not.toMatch(/requestLegacyExternalStorage/);
  });
  it('registers the plugin before super.onCreate (Capacitor requirement for local plugins)', () => {
    expect(main.indexOf('registerPlugin(TawzeStoragePlugin.class)')).toBeGreaterThan(-1);
    expect(main.indexOf('registerPlugin(TawzeStoragePlugin.class)')).toBeLessThan(main.indexOf('super.onCreate(savedInstanceState)'));
  });
  it('asks for a persistable read+write folder grant and keeps it', () => {
    expect(java).toContain('ACTION_OPEN_DOCUMENT_TREE'); expect(java).toContain('FLAG_GRANT_PERSISTABLE_URI_PERMISSION'); expect(java).toContain('takePersistableUriPermission');
    expect(java).toContain('FLAG_GRANT_WRITE_URI_PERMISSION'); expect(java).toContain('getPersistedUriPermissions');
  });
  it('accepts only the exact folder Download/Tawze3/AutoBackup on primary storage, and persists nothing for any other folder', () => {
    expect(java).toContain(`REQUIRED_DOCUMENT_ID = "primary:${AUTO_FOLDER_LABEL}"`);
    const wrong = java.indexOf('wrongFolder'); expect(wrong).toBeGreaterThan(-1);
    expect(java.indexOf('resolver().takePersistableUriPermission(')).toBeGreaterThan(java.indexOf('if (!authorityOk || !sameFolder(documentId))'));
  });
  it('uses the system Save-as screen for manual export and never overwrites in the backup folder', () => {
    expect(java).toContain('ACTION_CREATE_DOCUMENT'); expect(java).toContain('createDocument(resolver()'); expect(java).not.toMatch(/openOutputStream\([^)]*"rwt?"/);
  });
  it('removeFile only accepts automatic-backup names, with the SAME pattern as the JS side', () => {
    const m = /AUTO_NAME = Pattern\.compile\("(.+)"\)/.exec(java)!; expect(m).not.toBeNull();
    const re = new RegExp(m[1]!.replace(/\\\\/g, '\\'));
    for (const n of ['tawze3-backup-2026-11-29.json', 'tawze3-backup-2026-11-29 (1).json', 'tawze3-backup-2026-11-29-10-20-30.json', 'tawze3-backup-2026-11-29.json.tmp', 'manual.json', 'tawze3-before-restore-2026-11-01.json', '../tawze3-backup-2026-11-29.json'])
      expect(re.test(n), n).toBe(parseAutoName(n) !== null);
    expect(java).toMatch(/removeFile[\s\S]*AUTO_NAME\.matcher\(name\)\.matches\(\)[\s\S]*NOT_ALLOWED/);
  });
  it('the FileProvider used by Share exists, is not exported, and grants per-URI only', () => {
    expect(manifest).toMatch(/FileProvider[\s\S]*exported="false"[\s\S]*grantUriPermissions="true"/);
  });
  it('does not use background services or alarms', () => { expect(manifest).not.toMatch(/<service|<receiver|AlarmManager|WorkManager/); expect(java).not.toMatch(/AlarmManager|WorkManager|JobScheduler/); });
});
