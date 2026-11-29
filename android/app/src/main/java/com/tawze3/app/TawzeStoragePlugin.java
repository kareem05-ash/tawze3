package com.tawze3.app;

import android.app.Activity;
import android.content.ContentResolver;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.UriPermission;
import android.database.Cursor;
import android.net.Uri;
import android.os.Build;
import android.provider.DocumentsContract;
import androidx.activity.result.ActivityResult;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.util.regex.Pattern;

/**
 * Storage bridge for the backup system. No storage permission is requested: everything goes through the Storage Access Framework.
 *
 *  - Automatic backups: the user grants access ONCE to the folder  Internal storage/Download/Tawze3/AutoBackup  (ACTION_OPEN_DOCUMENT_TREE).
 *    The grant is persisted (takePersistableUriPermission) and survives app restarts and device reboots. Android removes the grant when the
 *    app is uninstalled; the files themselves stay in Download. After a reinstall the user selects the same folder again (see status()).
 *  - Manual export: ACTION_CREATE_DOCUMENT, i.e. the system "Save as" screen where the user chooses folder, provider and file name.
 *
 * Safety rules enforced HERE as well as in JS (defence in depth):
 *  - the selected folder must be exactly primary:Download/Tawze3/AutoBackup, otherwise nothing is stored;
 *  - files are only ever CREATED (the provider picks a unique name instead of overwriting);
 *  - removeFile() refuses every name that is not an automatic-backup file name.
 */
@CapacitorPlugin(name = "TawzeStorage")
public class TawzeStoragePlugin extends Plugin {

    private static final String PREFS = "tawze3_backup_storage";
    private static final String KEY_TREE = "auto_backup_tree_uri";
    private static final String EXTERNAL_STORAGE_AUTHORITY = "com.android.externalstorage.documents";
    static final String REQUIRED_DOCUMENT_ID = "primary:Download/Tawze3/AutoBackup";
    static final String REQUIRED_LABEL = "Download/Tawze3/AutoBackup";
    private static final Pattern AUTO_NAME = Pattern.compile("^tawze3-backup-\\d{4}-\\d{2}-\\d{2}( \\(\\d+\\))?\\.json$");
    private static final Pattern SAFE_NAME = Pattern.compile("^[A-Za-z0-9][A-Za-z0-9._ ()-]{0,120}\\.json$");
    private static final long MAX_READ_BYTES = 64L * 1024L * 1024L;

    private SharedPreferences prefs() {
        return getContext().getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    private ContentResolver resolver() {
        return getContext().getContentResolver();
    }

    private static boolean sameFolder(String documentId) {
        return documentId != null && REQUIRED_DOCUMENT_ID.equalsIgnoreCase(documentId);
    }

    // ------------------------------------------------------------------------------------------------------------------------------
    // Folder selection
    // ------------------------------------------------------------------------------------------------------------------------------

    @PluginMethod
    public void pickBackupDirectory(PluginCall call) {
        Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT_TREE);
        intent.addFlags(
            Intent.FLAG_GRANT_READ_URI_PERMISSION |
            Intent.FLAG_GRANT_WRITE_URI_PERMISSION |
            Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION |
            Intent.FLAG_GRANT_PREFIX_URI_PERMISSION
        );
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            // Only a hint: if the folder does not exist yet the picker opens somewhere else and the user can create it there.
            intent.putExtra(DocumentsContract.EXTRA_INITIAL_URI, DocumentsContract.buildDocumentUri(EXTERNAL_STORAGE_AUTHORITY, REQUIRED_DOCUMENT_ID));
        }
        startActivityForResult(call, intent, "pickBackupDirectoryResult");
    }

    @ActivityCallback
    private void pickBackupDirectoryResult(PluginCall call, ActivityResult result) {
        if (call == null) return;
        Intent data = result.getData();
        if (result.getResultCode() != Activity.RESULT_OK || data == null || data.getData() == null) {
            JSObject out = new JSObject();
            out.put("cancelled", true);
            call.resolve(out);
            return;
        }
        Uri tree = data.getData();
        String documentId;
        try {
            documentId = DocumentsContract.getTreeDocumentId(tree);
        } catch (Exception e) {
            call.reject("The selected location is not a folder", "NOT_A_FOLDER");
            return;
        }
        boolean authorityOk = EXTERNAL_STORAGE_AUTHORITY.equals(tree.getAuthority());
        if (!authorityOk || !sameFolder(documentId)) {
            // Nothing is stored and no permission is persisted for a wrong folder.
            JSObject out = new JSObject();
            out.put("cancelled", false);
            out.put("wrongFolder", true);
            out.put("selected", documentId);
            call.resolve(out);
            return;
        }
        try {
            int flags = data.getFlags() & (Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_GRANT_WRITE_URI_PERMISSION);
            resolver().takePersistableUriPermission(tree, flags);
            String previous = prefs().getString(KEY_TREE, null);
            prefs().edit().putString(KEY_TREE, tree.toString()).apply();
            if (previous != null && !previous.equals(tree.toString())) {
                try {
                    resolver().releasePersistableUriPermission(Uri.parse(previous), Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_GRANT_WRITE_URI_PERMISSION);
                } catch (Exception ignored) {
                    // the old grant may already be gone; irrelevant
                }
            }
        } catch (Exception e) {
            call.reject("Could not keep access to the folder: " + e.getMessage(), "PERSIST_FAILED");
            return;
        }
        JSObject out = new JSObject();
        out.put("cancelled", false);
        out.put("wrongFolder", false);
        call.resolve(out);
    }

    // ------------------------------------------------------------------------------------------------------------------------------
    // Folder status
    // ------------------------------------------------------------------------------------------------------------------------------

    /** state: not-configured | revoked | missing | ready. Never touches any file. */
    @PluginMethod
    public void getDirectoryStatus(PluginCall call) {
        JSObject out = new JSObject();
        out.put("label", REQUIRED_LABEL);
        out.put("state", computeState());
        call.resolve(out);
    }

    private String computeState() {
        String stored = prefs().getString(KEY_TREE, null);
        if (stored == null) return "not-configured";
        Uri tree = Uri.parse(stored);
        boolean granted = false;
        for (UriPermission p : resolver().getPersistedUriPermissions()) {
            if (p.getUri().equals(tree) && p.isReadPermission() && p.isWritePermission()) {
                granted = true;
                break;
            }
        }
        if (!granted) return "revoked";
        try {
            Uri doc = DocumentsContract.buildDocumentUriUsingTree(tree, DocumentsContract.getTreeDocumentId(tree));
            try (Cursor c = resolver().query(doc, new String[] { DocumentsContract.Document.COLUMN_MIME_TYPE, DocumentsContract.Document.COLUMN_FLAGS }, null, null, null)) {
                if (c == null || !c.moveToFirst()) return "missing";
                if (!DocumentsContract.Document.MIME_TYPE_DIR.equals(c.getString(0))) return "missing";
                if ((c.getInt(1) & DocumentsContract.Document.FLAG_DIR_SUPPORTS_CREATE) == 0) return "revoked";
            }
        } catch (SecurityException e) {
            return "revoked";
        } catch (Exception e) {
            return "missing";
        }
        return "ready";
    }

    private Uri requireTree(PluginCall call) {
        String state = computeState();
        if (!"ready".equals(state)) {
            call.reject("Backup folder is not accessible (" + state + ")", "FOLDER_" + state.toUpperCase().replace('-', '_'));
            return null;
        }
        return Uri.parse(prefs().getString(KEY_TREE, ""));
    }

    // ------------------------------------------------------------------------------------------------------------------------------
    // Files inside the backup folder
    // ------------------------------------------------------------------------------------------------------------------------------

    private static final class Entry {
        String documentId;
        String name;
        long size;
        long modified;
    }

    private java.util.List<Entry> children(Uri tree) throws IOException {
        java.util.ArrayList<Entry> out = new java.util.ArrayList<>();
        Uri childrenUri = DocumentsContract.buildChildDocumentsUriUsingTree(tree, DocumentsContract.getTreeDocumentId(tree));
        String[] cols = {
            DocumentsContract.Document.COLUMN_DOCUMENT_ID,
            DocumentsContract.Document.COLUMN_DISPLAY_NAME,
            DocumentsContract.Document.COLUMN_SIZE,
            DocumentsContract.Document.COLUMN_LAST_MODIFIED,
            DocumentsContract.Document.COLUMN_MIME_TYPE
        };
        try (Cursor c = resolver().query(childrenUri, cols, null, null, null)) {
            if (c == null) throw new IOException("The folder could not be listed");
            while (c.moveToNext()) {
                if (DocumentsContract.Document.MIME_TYPE_DIR.equals(c.getString(4))) continue;
                Entry e = new Entry();
                e.documentId = c.getString(0);
                e.name = c.getString(1);
                e.size = c.isNull(2) ? -1 : c.getLong(2);
                e.modified = c.isNull(3) ? 0 : c.getLong(3);
                out.add(e);
            }
        }
        return out;
    }

    private Entry find(Uri tree, String name) throws IOException {
        for (Entry e : children(tree)) if (e.name != null && e.name.equals(name)) return e;
        return null;
    }

    @PluginMethod
    public void listFiles(PluginCall call) {
        Uri tree = requireTree(call);
        if (tree == null) return;
        try {
            JSArray files = new JSArray();
            for (Entry e : children(tree)) {
                JSObject o = new JSObject();
                o.put("name", e.name);
                o.put("size", e.size);
                o.put("modified", e.modified);
                files.put(o);
            }
            JSObject out = new JSObject();
            out.put("files", files);
            call.resolve(out);
        } catch (Exception e) {
            call.reject("Could not list the backup folder: " + e.getMessage(), "LIST_FAILED");
        }
    }

    @PluginMethod
    public void readFile(PluginCall call) {
        Uri tree = requireTree(call);
        if (tree == null) return;
        String name = call.getString("name");
        if (name == null) {
            call.reject("name is required", "BAD_ARGUMENT");
            return;
        }
        try {
            Entry e = find(tree, name);
            if (e == null) {
                call.reject("File not found", "NOT_FOUND");
                return;
            }
            Uri uri = DocumentsContract.buildDocumentUriUsingTree(tree, e.documentId);
            try (InputStream in = resolver().openInputStream(uri)) {
                if (in == null) throw new IOException("Could not open the file");
                ByteArrayOutputStream buf = new ByteArrayOutputStream();
                byte[] chunk = new byte[64 * 1024];
                long total = 0;
                int n;
                while ((n = in.read(chunk)) > 0) {
                    total += n;
                    if (total > MAX_READ_BYTES) throw new IOException("File is too large to be a backup");
                    buf.write(chunk, 0, n);
                }
                JSObject out = new JSObject();
                out.put("text", new String(buf.toByteArray(), StandardCharsets.UTF_8));
                call.resolve(out);
            }
        } catch (Exception ex) {
            call.reject("Could not read the file: " + ex.getMessage(), "READ_FAILED");
        }
    }

    /**
     * Creates a NEW file. Never overwrites: when the name is taken the provider returns a unique name such as "x (1).json";
     * the real name is returned. If writing fails or the written size does not match, the file created by THIS call is removed again.
     */
    @PluginMethod
    public void createFile(PluginCall call) {
        Uri tree = requireTree(call);
        if (tree == null) return;
        String name = call.getString("name");
        String text = call.getString("text");
        if (name == null || text == null || !SAFE_NAME.matcher(name).matches()) {
            call.reject("Invalid file name or content", "BAD_ARGUMENT");
            return;
        }
        byte[] bytes = text.getBytes(StandardCharsets.UTF_8);
        Uri created = null;
        try {
            Uri parent = DocumentsContract.buildDocumentUriUsingTree(tree, DocumentsContract.getTreeDocumentId(tree));
            created = DocumentsContract.createDocument(resolver(), parent, "application/json", name);
            if (created == null) throw new IOException("The file could not be created");
            try (OutputStream os = resolver().openOutputStream(created, "w")) {
                if (os == null) throw new IOException("Could not open the file for writing");
                os.write(bytes);
                os.flush();
            }
            String[] cols = { DocumentsContract.Document.COLUMN_DISPLAY_NAME, DocumentsContract.Document.COLUMN_SIZE };
            String actualName = name;
            long actualSize = -1;
            try (Cursor c = resolver().query(created, cols, null, null, null)) {
                if (c != null && c.moveToFirst()) {
                    actualName = c.getString(0);
                    actualSize = c.isNull(1) ? -1 : c.getLong(1);
                }
            }
            if (actualSize >= 0 && actualSize != bytes.length) throw new IOException("Written size does not match (" + actualSize + " of " + bytes.length + ")");
            JSObject out = new JSObject();
            out.put("name", actualName);
            out.put("size", bytes.length);
            call.resolve(out);
        } catch (Exception ex) {
            if (created != null) {
                try {
                    DocumentsContract.deleteDocument(resolver(), created); // only the file this call just created
                } catch (Exception ignored) {
                    // nothing else can be done; JS treats an invalid/partial file as "not a backup" and never deletes it
                }
            }
            call.reject("Could not write the backup: " + ex.getMessage(), "WRITE_FAILED");
        }
    }

    @PluginMethod
    public void removeFile(PluginCall call) {
        Uri tree = requireTree(call);
        if (tree == null) return;
        String name = call.getString("name");
        if (name == null || !AUTO_NAME.matcher(name).matches()) {
            call.reject("Only automatic backup files can be removed", "NOT_ALLOWED");
            return;
        }
        try {
            Entry e = find(tree, name);
            if (e == null) {
                call.reject("File not found", "NOT_FOUND");
                return;
            }
            boolean ok = DocumentsContract.deleteDocument(resolver(), DocumentsContract.buildDocumentUriUsingTree(tree, e.documentId));
            if (!ok) throw new IOException("The provider refused to delete the file");
            call.resolve();
        } catch (Exception ex) {
            call.reject("Could not delete the file: " + ex.getMessage(), "DELETE_FAILED");
        }
    }

    // ------------------------------------------------------------------------------------------------------------------------------
    // Manual export: system "Save as" screen
    // ------------------------------------------------------------------------------------------------------------------------------

    @PluginMethod
    public void exportFile(PluginCall call) {
        String name = call.getString("name");
        String text = call.getString("text");
        if (name == null || text == null || name.isEmpty()) {
            call.reject("name and text are required", "BAD_ARGUMENT");
            return;
        }
        Intent intent = new Intent(Intent.ACTION_CREATE_DOCUMENT);
        intent.addCategory(Intent.CATEGORY_OPENABLE);
        intent.setType("application/json");
        intent.putExtra(Intent.EXTRA_TITLE, name);
        startActivityForResult(call, intent, "exportFileResult");
    }

    @ActivityCallback
    private void exportFileResult(PluginCall call, ActivityResult result) {
        if (call == null) return;
        Intent data = result.getData();
        if (result.getResultCode() != Activity.RESULT_OK || data == null || data.getData() == null) {
            JSObject out = new JSObject();
            out.put("cancelled", true);
            call.resolve(out);
            return;
        }
        final Uri target = data.getData();
        final byte[] bytes = call.getString("text", "").getBytes(StandardCharsets.UTF_8);
        new Thread(() -> {
            try {
                OutputStream os;
                try {
                    os = resolver().openOutputStream(target, "wt"); // truncate: a replaced file must not keep a stale tail
                } catch (Exception truncateUnsupported) {
                    os = resolver().openOutputStream(target, "w");
                }
                if (os == null) throw new IOException("Could not open the destination for writing");
                try (OutputStream out = os) {
                    out.write(bytes);
                    out.flush();
                }
                String name = null;
                long size = -1;
                try (Cursor c = resolver().query(target, new String[] { DocumentsContract.Document.COLUMN_DISPLAY_NAME, DocumentsContract.Document.COLUMN_SIZE }, null, null, null)) {
                    if (c != null && c.moveToFirst()) {
                        name = c.getString(0);
                        size = c.isNull(1) ? -1 : c.getLong(1);
                    }
                }
                if (size >= 0 && size != bytes.length) throw new IOException("Written size does not match (" + size + " of " + bytes.length + ")");
                JSObject out = new JSObject();
                out.put("cancelled", false);
                out.put("name", name == null ? "" : name);
                out.put("size", bytes.length);
                call.resolve(out);
            } catch (Exception ex) {
                call.reject("Could not write the file: " + ex.getMessage(), "WRITE_FAILED");
            }
        }).start();
    }
}
