# Backup and restore

## Two kinds of backup (they never mix)

| | Automatic backups | Manual export / share |
|---|---|---|
| Where | `Internal storage/Download/Tawze3/AutoBackup/` (public Downloads, visible in the Files app) | wherever the user picks in Android's "Save as" screen (Downloads, Documents, a cloud provider ...), or sent through the share sheet (WhatsApp, Drive, Gmail ...) |
| Names | `tawze3-backup-YYYY-MM-DD.json` (local date) | `tawze3-backup-YYYY-MM-DD-HH-MM-SS.json` (`.enc.json` when encrypted) |
| Created | at most once per local day, when the app starts or returns to the foreground | only when the user taps Export / Share |
| Cleanup | newest 7 valid days kept; older **valid** automatic files removed | **never** deleted by the app |

All files use the same format (JSON, schema version, SHA-256 checksum; optional AES-256-GCM passphrase for manual ones — **a forgotten passphrase cannot be recovered**). Automatic backups are not encrypted (they are plain files in Downloads, readable by any app the user allows to read storage, and by anyone with the phone unlocked: see "Known trade-offs").

## Storage mechanism (Android)

* **Storage Access Framework**, implemented by the small local plugin `android/app/src/main/java/com/tawze3/app/TawzeStoragePlugin.java` (registered in `MainActivity`). No storage permission is declared or requested.
* Why not the Capacitor Filesystem plugin or a plain path: since Android 10 (API 29) an app cannot write arbitrary folders of public Downloads through file paths, and Capacitor's Filesystem plugin has no public-Downloads directory or persisted folder grants. A "classic" permission (`WRITE_EXTERNAL_STORAGE`) no longer grants this on API 30+, and `MANAGE_EXTERNAL_STORAGE` is far broader than needed (and restricted by Google Play). `MediaStore.Downloads` was considered: it lets an app create files there, but files from a previous installation are not reliably manageable after a reinstall, which is the requirement that matters most.
* The user grants the folder once (`ACTION_OPEN_DOCUMENT_TREE`, hint pointing at `Download/Tawze3/AutoBackup`). The app only accepts exactly `primary:Download/Tawze3/AutoBackup`; any other folder is refused and nothing is stored for it. The grant is persisted with `takePersistableUriPermission` and the tree URI is kept in the app's private SharedPreferences (not in the database, so it is never part of a backup).
* The picker on Android 11+ does not allow choosing the `Download` folder itself, but does allow its sub-folders. If `Tawze3/AutoBackup` does not exist yet, the user creates it inside the picker (the UI says so).
* There is **no silent fallback** to private storage. Without access the app creates nothing and deletes nothing, and says so.

### Permission lifetime

| Event | What happens |
|---|---|
| App restart, phone reboot, app update | grant persists; backups continue |
| Folder deleted or storage unavailable | status `missing`: explanation shown, nothing deleted; recreate the folder and select it again |
| User revokes access / **uninstall** | Android drops the grant (we do **not** claim it survives uninstall). The files stay in Downloads. After reinstalling, status is `revoked`; the user taps "Reconnect" and selects the same `Download/Tawze3/AutoBackup`. The app then lists the existing files and only creates today's backup if no valid one exists. Nothing is overwritten or removed because of the reinstall. |
| Android Auto Backup restores app preferences on reinstall (`allowBackup=true`) | the restored folder URI is useless without the grant, so status is still `revoked`; same recovery |

## Daily backup and retention (`src/services/autoBackup.ts`)

On start and on every return to the foreground (`@capacitor/app` `appStateChange`; `visibilitychange` in the browser) the app calls `runAutoBackupIfDue`:

1. Auto-backup switched off → nothing.
2. Folder not `ready` (not configured / revoked / missing / unsupported) → nothing is created, nothing is deleted.
3. List the folder. Files named `tawze3-backup-<date>.json` (optionally ` (n)`) for **today** are read and fully validated (JSON, format, checksum, schema, known tables/columns). A valid one → no new file.
4. Otherwise: build the backup, validate it, write it as a **new** file (the provider picks a unique name instead of overwriting), read it back, validate and compare with what was written. If any step fails, only the file created by this very run is removed (best effort) and every old backup stays untouched. The error is shown on the Backup page.
5. Only after a valid backup for today is confirmed, retention runs: the newest **7 distinct days that have a valid file** are kept; valid files of older days are removed one by one (a failed delete is reported and does not stop the rest).

Overlap protection: concurrent triggers share one in-flight run per store; once a run verified today's file, further resumes cost one folder listing (file still present with the same size) and no file reads. Navigating between screens triggers nothing. No timers, no background service: **if the app is not running, nothing is created and nothing is cleaned up.**

### "Latest 7 existing", not "last 7 days"

Opened on 1 Nov and again on 10 Nov: the app creates the 10 Nov backup and keeps the latest 7 valid days that exist (1 Nov, 10 Nov and up to 5 earlier ones). It never invents files for 2–9 Nov.

### What is never deleted

Manual exports, `tawze3-before-restore-*` safety copies, `.tmp` or any differently named file, encrypted files, **corrupt / empty / incomplete / unreadable files** (they may be recoverable; they are shown with a warning and the user decides in the Files app), files dated after today (clock mistake; they are also not counted towards the 7), and anything while access is missing. A corrupt file with today's name does not count as today's backup; the new one is created next to it as `... (1).json`. Duplicate valid files of a retained day are kept. The native `removeFile` refuses every name that is not an automatic-backup name as a second safety net.

### Why not write-to-temp-then-rename

Renaming through SAF providers may rewrite or uniquify display names and cannot be verified without a device. Equivalent safety: the new file never replaces an existing one, it is validated by reading it back before anything old is touched, and a failed or interrupted file is never counted as valid and never causes a deletion. An interrupted write can therefore leave one incomplete file with a dated name; it is reported as corrupt and left alone.

## Manual export

"Export" opens Android's native **Save as** screen (`ACTION_CREATE_DOCUMENT`) through the same plugin, with a suggested name. The user chooses folder/provider and may rename; the system decides what happens on a name clash. The app writes the validated backup (truncating mode), checks the written size, and reports success; cancelling shows a neutral message and records nothing. There is no fixed-path fallback on Android (in a desktop browser during development it is an ordinary download).

## Sharing

"Share a new backup" (or "Share" on a listed valid automatic backup) validates the text, writes a temporary copy to `cache/share/`, and opens the Android share sheet through `@capacitor/share`, which converts it to a `content://` URI with the app's `FileProvider` (`<app id>.fileprovider`, not exported, per-URI read grant). WhatsApp or any other target can be picked; **nothing is sent until the user confirms in that app.** The temporary copy is not deleted while the target may still be reading it; it is removed before the next share and at the next app start, only inside `cache/share/` (never the backup folder).

## Restore

The file is validated first (format, checksum, schema version, known tables/columns). A **safety copy of the current data** is saved BEFORE anything changes: into the visible backup folder (`tawze3-before-restore-*.json`) when it is accessible, otherwise into the app's private storage (the user is told which). The replacement is one transaction. Backups from older schema versions restore into the current schema. The current PIN is kept. The backup format is unchanged by this work.

## Known trade-offs

* Automatic backups are plain JSON in public Downloads: apps that the user lets read all files could read them. Encrypting them would need a stored secret and was not part of the request.
* A phone lost, destroyed or reset also loses the Downloads folder: copy files elsewhere or share them regularly ("WhatsApp to myself").
* Not promised: automatic WhatsApp or cloud upload.

## Device test checklist (cannot be verified from the development environment)

Android 10, 11, 13 and 14/15 if possible.
1. Fresh install → Backup page shows "folder not selected" and creates nothing. Tap *Choose folder*; create `Download/Tawze3/AutoBackup` in the picker if needed; select it → success message, today's file appears, visible in the Files app under Download/Tawze3/AutoBackup.
2. Pick a wrong folder (e.g. `Download` or `Documents`) → refused with an explanation (on Android 11+ the system may block `Download` itself first).
3. Close and reopen the app several times the same day, switch to WhatsApp and back → still one file for today.
4. Kill the app, reboot the phone, open → folder still connected, no re-selection.
5. Change the date (or wait) over 8+ days → at most 7 dated files remain; a copy of an old valid file you put there with an older date is handled per the rules; a hand-made `notes.txt`, a manual export and a renamed corrupt `.json` are untouched.
6. Delete the folder in Files → status "missing", nothing crashes; recreate and reconnect.
7. **Reinstall:** uninstall → files remain in Downloads → install the same signed build → status "revoked" with the recovery explanation → Reconnect, select the same folder → old backups are listed, none deleted/overwritten, today's backup is created only if no valid one exists.
8. Export: choose Downloads, then Documents, then a cloud provider if installed; cancel once (neutral message, no file); export twice with the same name (system decides); restore from each exported file.
9. Share: share a fresh backup and an existing automatic one; WhatsApp is offered; attachment opens/restores correctly; cancelling the sheet is quiet; nothing is sent automatically.
10. Restore from an automatic backup: the safety copy appears in the backup folder, data is replaced, PIN unchanged.
11. Forms (in-memory only): start an invoice, switch tabs and screens, return → data is still there; send the app to the background briefly (draft remains while the process lives); force-stop the app → the draft is gone (expected).
