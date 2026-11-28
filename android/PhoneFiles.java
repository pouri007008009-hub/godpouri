package io.godpouri.companion;

import android.content.ContentResolver;
import android.database.Cursor;
import android.net.Uri;
import android.provider.DocumentsContract;
import android.provider.DocumentsContract.Document;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.Locale;
import java.util.UUID;
import java.util.regex.Pattern;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

final class PhoneFiles {
    static final class FileProblem extends IOException {
        FileProblem(String message) { super(message); }
    }

    private static final long MAX_WRITE_BYTES = 64L * 1024 * 1024;
    private static final String[] COLUMNS = {
        Document.COLUMN_DOCUMENT_ID, Document.COLUMN_DISPLAY_NAME, Document.COLUMN_MIME_TYPE,
        Document.COLUMN_FLAGS, Document.COLUMN_SIZE, Document.COLUMN_LAST_MODIFIED
    };
    private static final Pattern BLOCKED = Pattern.compile(
        "^(?:\\.|node_modules$|__pycache__$|AppData$|Windows$|Program Files(?: \\(x86\\))?$)|~\\d"
            + "|(?:^|[-_. ])(?:credentials?|secrets?|tokens?|passwords?|private[-_ ]?keys?"
            + "|(?:student|patient)[-_ ]?(?:records?|data|scores?)|database[-_ ]?dump)(?:$|[-_. ])",
        Pattern.CASE_INSENSITIVE);
    private static final Pattern INVALID = Pattern.compile("[<>:\"|?*\\\\\\p{Cntrl}]");
    private static final Pattern DEVICE = Pattern.compile(
        "^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\\.|$)", Pattern.CASE_INSENSITIVE);
    private final ContentResolver resolver;
    private final Uri tree;
    private final String rootId;
    private final String session = UUID.randomUUID().toString();
    private final boolean writable;

    static boolean allowedTree(Uri uri) {
        if (uri == null || !"content".equals(uri.getScheme()) ||
            !"com.android.externalstorage.documents".equals(uri.getAuthority()) || !DocumentsContract.isTreeUri(uri)) return false;
        String id = DocumentsContract.getTreeDocumentId(uri).toLowerCase(Locale.ROOT);
        int split = id.indexOf(':');
        if (split < 1 || split + 1 >= id.length()) return false;
        String relative = id.substring(split + 1);
        if (relative.equals("android") || relative.startsWith("android/") || relative.equals("download")) return false;
        try {
            path(relative, false);
            return true;
        } catch (IOException error) {
            return false;
        }
    }

    PhoneFiles(ContentResolver resolver, Uri tree, boolean writable) {
        if (!allowedTree(tree)) throw new IllegalArgumentException("پوشهٔ مجاز حافظهٔ گوشی را انتخاب کن.");
        this.resolver = resolver;
        this.tree = tree;
        this.rootId = DocumentsContract.getTreeDocumentId(tree);
        this.writable = writable;
    }

    JSONObject handle(JSONObject request) throws Exception {
        String kind = request.getString("kind");
        if (kind.equals("list")) return list(path(request.getString("path"), true));
        if (!kind.equals("inspect") && !kind.equals("apply")) throw new FileProblem("نوع درخواست گوشی معتبر نیست.");
        if (!writable) throw new FileProblem("جابه‌جایی و حذف در نشست گوشی فعال نیست.");
        String action = request.getString("action");
        if (!action.equals("move") && !action.equals("delete")) throw new FileProblem("عملیات گوشی معتبر نیست.");
        String source = path(request.getString("path"), false);
        String destination = action.equals("move") ? path(request.getString("destination"), true) : null;
        Candidate candidate = inspect(source, destination);
        if (kind.equals("inspect")) {
            return new JSONObject().put("size", candidate.item.size).put("sourceStamp", candidate.sourceStamp)
                .putOpt("destinationStamp", candidate.destinationStamp);
        }
        if (!candidate.sourceStamp.equals(request.optString("sourceStamp")) ||
            (destination != null && !candidate.destinationStamp.equals(request.optString("destinationStamp")))) {
            throw new FileProblem("فایل یا پوشهٔ مقصد پس از پیش‌نمایش تغییر کرده است.");
        }
        // حساب کردن هش فایل بزرگ زمان می‌بره. مهلت درخواست رو بعد از خوندن فایل هم ببین.
        if (Thread.currentThread().isInterrupted() || request.optLong("until") <= System.currentTimeMillis()) {
            throw new FileProblem("مهلت تأیید این درخواست گذشته است.");
        }
        apply(candidate, request.getLong("until"));
        return new JSONObject().put("verified", true);
    }

    private JSONObject list(String path) throws IOException, JSONException {
        JSONArray entries = new JSONArray();
        boolean truncated = false;
        try (Cursor rows = children(folder(path))) {
            int inspected = 0;
            while (rows.moveToNext()) {
                if (++inspected > 300 || entries.length() >= 60) {
                    truncated = true;
                    break;
                }
                Entry item = new Entry(rows);
                if (!allowedName(item.name)) continue;
                entries.put(new JSONObject().put("name", item.name).put("kind", item.directory ? "folder" : "file"));
            }
        }
        return new JSONObject().put("entries", entries).put("truncated", truncated);
    }

    private Candidate inspect(String source, String destination) throws Exception {
        int lastSlash = source.lastIndexOf('/');
        String itemName = source.substring(lastSlash + 1);
        String parentPath = lastSlash < 0 ? "" : source.substring(0, lastSlash);
        String parentId = folder(parentPath);
        Entry item = find(parentId, itemName);
        if (item == null || item.directory || item.size < 0 || item.modified <= 0) {
            throw new FileProblem("فایل پیدا نشد یا اطلاعات کافی برای تأیید هویت آن ندارد.");
        }
        String destinationId = null;
        String destinationStamp = null;
        if (destination == null) {
            if ((item.flags & Document.FLAG_SUPPORTS_DELETE) == 0) throw new FileProblem("این ارائه‌دهنده اجازهٔ حذف فایل را نمی‌دهد.");
        } else {
            if ((item.flags & Document.FLAG_SUPPORTS_MOVE) == 0) throw new FileProblem("این ارائه‌دهنده جابه‌جایی مستقیم فایل را پشتیبانی نمی‌کند.");
            destinationId = folder(destination);
            if (parentId.equals(destinationId) || find(destinationId, item.name) != null) {
                throw new FileProblem("مقصد باید متفاوت و بدون فایل هم‌نام باشد.");
            }
            destinationStamp = stamp("destination", destination, destinationId);
        }
        if (item.size > MAX_WRITE_BYTES) throw new FileProblem("برای تغییر، اندازهٔ فایل باید حداکثر ۶۴ مگابایت باشد.");
        String contentHash = hashFile(item);
        Entry checked = find(parentId, itemName);
        if (!item.sameVersion(checked)) throw new FileProblem("فایل هنگام بررسی تغییر کرد.");
        String sourceStamp = stamp("source", source, parentId, item.id, Long.toString(item.size),
            Long.toString(item.modified), contentHash);
        return new Candidate(item, parentId, destinationId, sourceStamp, destinationStamp, contentHash);
    }

    private void apply(Candidate candidate, long until) throws Exception {
        Entry current = find(candidate.parentId, candidate.item.name);
        if (!candidate.item.sameVersion(current) || !candidate.contentHash.equals(hashFile(current))) {
            throw new FileProblem("نسخهٔ فایل هنگام تأیید نهایی عوض شد.");
        }
        if (candidate.destinationId != null && find(candidate.destinationId, candidate.item.name) != null) {
            throw new FileProblem("فایل هم‌نامی در مقصد وجود دارد.");
        }
        if (Thread.currentThread().isInterrupted() || until <= System.currentTimeMillis()) throw new FileProblem("مهلت اقدام گذشته است.");
        Uri source = doc(candidate.item.id);
        if (candidate.destinationId == null) {
            if (!DocumentsContract.deleteDocument(resolver, source)) throw new FileProblem("اندروید حذف را تأیید نکرد.");
        } else {
            Uri moved = DocumentsContract.moveDocument(resolver, source, doc(candidate.parentId), doc(candidate.destinationId));
            if (moved == null) throw new FileProblem("اندروید جابه‌جایی را تأیید نکرد.");
            Entry result = find(candidate.destinationId, candidate.item.name);
            if (result == null || !result.id.equals(DocumentsContract.getDocumentId(moved)) ||
                result.size != candidate.item.size || !candidate.contentHash.equals(hashFile(result))) {
                throw new FileProblem("فایل مقصد پس از جابه‌جایی قابل‌تأیید نبود.");
            }
        }
        if (find(candidate.parentId, candidate.item.name) != null) throw new FileProblem("غیبت فایل در مسیر قبلی تأیید نشد.");
    }

    private Uri doc(String id) {
        return DocumentsContract.buildDocumentUriUsingTree(tree, id);
    }

    private Cursor children(String parent) throws IOException {
        Uri uri = DocumentsContract.buildChildDocumentsUriUsingTree(tree, parent);
        Cursor rows = resolver.query(uri, COLUMNS, null, null, null);
        if (rows == null) throw new FileProblem("اندروید فهرست پوشه را در اختیار برنامه نگذاشت.");
        return rows;
    }

    private String folder(String path) throws IOException {
        String folderId = rootId;
        if (path.isEmpty()) return folderId;
        for (String name : path.split("/")) {
            Entry item = find(folderId, name);
            if (item == null || !item.directory) throw new FileProblem("پوشهٔ انتخاب‌شده پیدا نشد.");
            folderId = item.id;
        }
        return folderId;
    }

    private Entry find(String parent, String name) throws IOException {
        Entry found = null;
        try (Cursor rows = children(parent)) {
            int inspected = 0;
            while (rows.moveToNext()) {
                if (++inspected > 1200) throw new FileProblem("پوشه برای بررسی مطمئن خیلی بزرگ است.");
                if (!name.equals(rows.getString(1))) continue;
                if (found != null) throw new FileProblem("چند مورد هم‌نام وجود دارد.");
                found = new Entry(rows);
            }
        }
        return found;
    }

    private static String path(String value, boolean allowRoot) throws IOException {
        if (value.isEmpty() && allowRoot) return "";
        if (value.length() > 220) throw new FileProblem("مسیر طولانی است.");
        for (String part : value.split("/", -1)) {
            if (!allowedName(part)) throw new FileProblem("مسیر گوشی معتبر نیست.");
        }
        return value;
    }

    private static boolean allowedName(String value) {
        return value != null && !value.isEmpty() && value.length() <= 220 && !value.contains("/") &&
            !value.matches(".*[\\u061c\\u200e\\u200f\\u202a-\\u202e\\u2066-\\u2069].*") &&
            !value.endsWith(".") && !value.endsWith(" ") && !BLOCKED.matcher(value).find() &&
            !DEVICE.matcher(value).find() && !INVALID.matcher(value).find();
    }

    private String hashFile(Entry item) throws IOException, NoSuchAlgorithmException {
        MessageDigest digest = MessageDigest.getInstance("SHA-256");
        byte[] block = new byte[64 * 1024];
        long total = 0;
        // فایل تا ۶۴ مگابایت جا داره. برای هش کردنش یه بافر کوچیک رو دوباره استفاده کن.
        try (InputStream input = resolver.openInputStream(doc(item.id))) {
            if (input == null) throw new FileProblem("فایل برای بررسی باز نشد.");
            int size;
            while ((size = input.read(block)) != -1) {
                total += size;
                if (total > MAX_WRITE_BYTES || Thread.currentThread().isInterrupted()) {
                    throw new FileProblem("بررسی محتوای فایل کامل نشد.");
                }
                digest.update(block, 0, size);
            }
        }
        if (total != item.size) throw new FileProblem("اندازهٔ فایل هنگام بررسی تغییر کرد.");
        return hex(digest.digest());
    }

    private String stamp(String... values) throws NoSuchAlgorithmException {
        // یه پوشه رو دوباره هم انتخاب کنی، نشست جدیده. پیش‌نمایش قبلی باید به همون اتصال قبلی تعلق داشته باشه.
        MessageDigest digest = MessageDigest.getInstance("SHA-256");
        digest.update((tree + "\n" + session + "\n").getBytes(StandardCharsets.UTF_8));
        for (String value : values) {
            digest.update((value.length() + ":" + value).getBytes(StandardCharsets.UTF_8));
        }
        return hex(digest.digest());
    }

    private static String hex(byte[] bytes) {
        StringBuilder result = new StringBuilder(64);
        for (byte value : bytes) {
            int unsigned = value & 0xff;
            result.append(Character.forDigit(unsigned >>> 4, 16));
            result.append(Character.forDigit(unsigned & 15, 16));
        }
        return result.toString();
    }

    private static final class Entry {
        final String id;
        final String name;
        final boolean directory;
        final int flags;
        final long size;
        final long modified;

        Entry(Cursor row) {
            id = row.getString(0);
            name = row.getString(1);
            directory = Document.MIME_TYPE_DIR.equals(row.getString(2));
            flags = row.getInt(3);
            size = row.isNull(4) ? -1 : row.getLong(4);
            modified = row.isNull(5) ? -1 : row.getLong(5);
        }

        boolean sameVersion(Entry other) {
            return other != null && !other.directory && id.equals(other.id) && size == other.size && modified == other.modified;
        }
    }

    private static final class Candidate {
        final Entry item;
        final String parentId;
        final String destinationId;
        final String sourceStamp;
        final String destinationStamp;
        final String contentHash;

        Candidate(Entry item, String parentId, String destinationId, String sourceStamp, String destinationStamp, String contentHash) {
            this.item = item;
            this.parentId = parentId;
            this.destinationId = destinationId;
            this.sourceStamp = sourceStamp;
            this.destinationStamp = destinationStamp;
            this.contentHash = contentHash;
        }
    }
}
