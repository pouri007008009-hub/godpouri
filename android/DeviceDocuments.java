package io.godpouri.companion;

import android.content.ContentResolver;
import android.database.Cursor;
import android.net.Uri;
import android.provider.DocumentsContract;
import android.provider.DocumentsContract.Document;
import android.util.Base64;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.security.MessageDigest;
import java.util.Arrays;
import org.json.JSONObject;
import org.json.JSONArray;

final class DeviceDocuments {
    private static final int CHUNK = 64 * 1024;
    private static final int MAX_ROLLBACK = 1024 * 1024;
    private final ContentResolver resolver;
    private final BridgeService.Pending request;
    private boolean changeAttempted;
    boolean attemptedChange() { return changeAttempted; }

    DeviceDocuments(ContentResolver resolver, BridgeService.Pending request) {
        this.resolver = resolver;
        this.request = request;
    }

    void checkTime() throws IOException {
        if (!request.live() || Thread.currentThread().isInterrupted()) throw new IOException();
    }

    static String reviewText(String text) {
        StringBuilder visible = new StringBuilder(text.length());
        for (int i = 0; i < text.length(); i++) {
            char c = text.charAt(i);
            boolean bidi = c == 0x061c || c == 0x200e || c == 0x200f ||
                (c >= 0x202a && c <= 0x202e) || (c >= 0x2066 && c <= 0x2069);
            if (bidi || (Character.isISOControl(c) && c != '\r' && c != '\n' && c != '\t')) {
                visible.append(String.format(java.util.Locale.ROOT, "[U+%04X]", (int)c));
            } else {
                visible.append(c);
            }
        }
        return visible.toString();
    }

    static Uri folderDocument(Uri tree) {
        return DocumentsContract.buildDocumentUriUsingTree(tree, DocumentsContract.getTreeDocumentId(tree));
    }

    String name(Uri uri) throws IOException {
        try (Cursor rows = resolver.query(uri, new String[]{Document.COLUMN_DISPLAY_NAME}, null, null, null)) {
            if (rows == null || !rows.moveToFirst()) throw new IOException();
            String name = rows.getString(0);
            if (!safeName(name)) throw new IOException();
            return name;
        }
    }

    private static boolean safeName(String name) {
        return name != null && !name.isEmpty() && name.length() <= 255 && !name.equals(".") && !name.equals("..") &&
            !java.util.regex.Pattern.compile("[/\\\\\\p{Cntrl}\\u061c\\u200e\\u200f\\u202a-\\u202e\\u2066-\\u2069]").matcher(name).find();
    }

    String childId(Uri tree, String name) throws IOException {
        Uri children = DocumentsContract.buildChildDocumentsUriUsingTree(tree, DocumentsContract.getTreeDocumentId(tree));
        try (Cursor rows = resolver.query(children, new String[]{Document.COLUMN_DOCUMENT_ID, Document.COLUMN_DISPLAY_NAME}, null, null, null)) {
            if (rows == null) throw new IOException();
            String found = null;
            while (rows.moveToNext()) {
                checkTime();
                if (!name.equals(rows.getString(1))) continue;
                if (found != null) throw new IOException();
                found = rows.getString(0);
            }
            return found;
        }
    }

    byte[] digest(Uri uri) throws Exception {
        MessageDigest hash = MessageDigest.getInstance("SHA-256");
        try (InputStream in = resolver.openInputStream(uri)) {
            if (in == null) throw new IOException();
            byte[] block = new byte[64 * 1024];
            int count;
            while ((count = in.read(block)) != -1) {
                checkTime();
                hash.update(block, 0, count);
            }
        }
        return hash.digest();
    }

    private JSONObject read(Uri source, String name) throws Exception {
        long offset = request.job.getLong("offset");
        int length = request.job.getInt("length");
        if (offset < 0 || length < 1 || length > CHUNK) throw new IOException();
        long size;
        try (Cursor rows = resolver.query(source, new String[]{Document.COLUMN_SIZE}, null, null, null)) {
            if (rows == null || !rows.moveToFirst() || rows.isNull(0)) throw new IOException();
            size = rows.getLong(0);
        }
        if (offset > size) throw new IOException();
        int wanted = (int)Math.min(length, size - offset);
        byte[] data = new byte[wanted];
        try (InputStream in = resolver.openInputStream(source)) {
            if (in == null) throw new IOException();
            for (long left = offset; left > 0;) {
                checkTime();
                long skipped = in.skip(left);
                if (skipped == 0) { if (in.read() < 0) throw new IOException(); skipped = 1; }
                left -= skipped;
            }
            for (int used = 0; used < wanted;) {
                checkTime();
                int count = in.read(data, used, wanted - used);
                if (count <= 0) throw new IOException();
                used += count;
            }
        }
        return new JSONObject().put("name", name).put("size", size).put("data", Base64.encodeToString(data, Base64.NO_WRAP));
    }

    private Uri create(Uri tree, String name, String type) throws Exception {
        if (!safeName(name) || childId(tree, name) != null) throw new IOException();
        checkTime();
        changeAttempted = true;
        Uri created = DocumentsContract.createDocument(resolver, folderDocument(tree), type, name);
        if (created == null) throw new IOException();
        if (!name.equals(name(created))) {
            DocumentsContract.deleteDocument(resolver, created);
            throw new IOException();
        }
        return created;
    }

    private void write(Uri target, byte[] bytes) throws IOException {
        try (OutputStream out = resolver.openOutputStream(target, "wt")) {
            if (out == null) throw new IOException();
            out.write(bytes);
        }
    }

    private byte[] backup(Uri source, boolean respectDeadline) throws IOException {
        try (InputStream in = resolver.openInputStream(source); ByteArrayOutputStream out = new ByteArrayOutputStream()) {
            if (in == null) throw new IOException();
            byte[] block = new byte[8192];
            int count;
            while ((count = in.read(block)) != -1) {
                if (respectDeadline) checkTime();
                if (out.size() + count > MAX_ROLLBACK) throw new IOException();
                out.write(block, 0, count);
            }
            return out.toByteArray();
        }
    }

    JSONObject perform(Uri source, Uri sourceFolder, Uri destination, byte[] previewHash) throws Exception {
        JSONObject job = request.job;
        String operation = job.getString("operation");
        if (operation.equals("list")) {
            Uri children = DocumentsContract.buildChildDocumentsUriUsingTree(destination, DocumentsContract.getTreeDocumentId(destination));
            JSONArray entries = new JSONArray();
            boolean truncated = false;
            try (Cursor rows = resolver.query(children, new String[]{Document.COLUMN_DISPLAY_NAME, Document.COLUMN_MIME_TYPE}, null, null, null)) {
                if (rows == null) throw new IOException();
                while (rows.moveToNext()) {
                    checkTime();
                    if (entries.length() == 120) { truncated = true; break; }
                    String item = rows.getString(0);
                    if (!safeName(item)) continue;
                    String kind = Document.MIME_TYPE_DIR.equals(rows.getString(1)) ? "folder" : "file";
                    entries.put(new JSONObject().put("name", item).put("kind", kind));
                }
            }
            return new JSONObject().put("entries", entries).put("truncated", truncated);
        }
        String label = source == null ? job.getString("filename") : name(source);
        checkTime();
        if (operation.equals("read")) return read(source, label);
        if (previewHash != null && !Arrays.equals(previewHash, digest(source))) throw new IOException();
        checkTime();
        switch (operation) {
            case "mkdir":
                create(destination, label, Document.MIME_TYPE_DIR);
                break;
            case "copy":
            case "create": {
                String mime = source == null ? "application/octet-stream" : resolver.getType(source);
                Uri target = create(destination, label, mime == null ? "application/octet-stream" : mime);
                try {
                    MessageDigest hash = MessageDigest.getInstance("SHA-256");
                    if (operation.equals("create")) {
                        byte[] bytes = payload();
                        write(target, bytes);
                        hash.update(bytes);
                    } else {
                        try (InputStream in = resolver.openInputStream(source); OutputStream out = resolver.openOutputStream(target, "wt")) {
                            if (in == null || out == null) throw new IOException();
                            byte[] block = new byte[64 * 1024];
                            int count;
                            while ((count = in.read(block)) != -1) {
                                checkTime();
                                out.write(block, 0, count);
                                hash.update(block, 0, count);
                            }
                        }
                    }
                    if (!Arrays.equals(hash.digest(), digest(target))) throw new IOException();
                } catch (Exception error) {
                    DocumentsContract.deleteDocument(resolver, target);
                    throw error;
                }
                break;
            }
            case "replace": {
                byte[] bytes = payload();
                byte[] old = backup(source, true);
                if (!Arrays.equals(MessageDigest.getInstance("SHA-256").digest(old), previewHash)) throw new IOException();
                checkTime();
                changeAttempted = true;
                try {
                    write(source, bytes);
                    if (!Arrays.equals(MessageDigest.getInstance("SHA-256").digest(bytes), digest(source))) throw new IOException();
                } catch (Exception error) {
                    // فقط نوشتهٔ ناقص همین درخواست رو برگردون. ویرایش تازهٔ یه برنامهٔ دیگه رو نگه دار.
                    byte[] current = backup(source, false);
                    if (current.length <= bytes.length && Arrays.equals(current, Arrays.copyOf(bytes, current.length))) write(source, old);
                    throw error;
                }
                break;
            }
            case "move": {
                String id = DocumentsContract.getDocumentId(source);
                if (!source.getAuthority().equals(sourceFolder.getAuthority()) || !source.getAuthority().equals(destination.getAuthority()) ||
                    !id.equals(childId(sourceFolder, label)) || childId(destination, label) != null) throw new IOException();
                checkTime();
                changeAttempted = true;
                Uri moved = DocumentsContract.moveDocument(resolver, source, folderDocument(sourceFolder), folderDocument(destination));
                if (moved == null || childId(sourceFolder, label) != null || !label.equals(name(moved)) ||
                    !DocumentsContract.getDocumentId(moved).equals(childId(destination, label)) ||
                    !Arrays.equals(previewHash, digest(moved))) throw new IOException();
                break;
            }
            case "delete":
                if (!source.getAuthority().equals(sourceFolder.getAuthority()) ||
                    !DocumentsContract.getDocumentId(source).equals(childId(sourceFolder, label))) throw new IOException();
                checkTime();
                changeAttempted = true;
                if (!DocumentsContract.deleteDocument(resolver, source)) throw new IOException();
                if (childId(sourceFolder, label) != null) throw new IOException();
                break;
            default:
                throw new IOException();
        }
        return new JSONObject().put("name", label);
    }

    private byte[] payload() throws Exception {
        byte[] bytes = Base64.decode(request.job.getString("data"), Base64.NO_WRAP);
        if (bytes.length > CHUNK) throw new IOException();
        return bytes;
    }
}
