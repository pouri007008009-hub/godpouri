package io.godpouri.companion;

import android.content.ContentResolver;
import android.database.Cursor;
import android.net.Uri;
import android.provider.DocumentsContract;
import android.provider.DocumentsContract.Document;
import android.util.Base64;
import java.io.*;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.*;
import org.json.JSONArray;
import org.json.JSONObject;

final class PathDocuments implements AutoCloseable {
    static final int BLOCK = 65536;
    static final class Grant {
        final Uri tree;
        final String base;
        final boolean writable;
        Grant(Uri tree, String primaryPath, boolean writable) {
            if (!PhoneFiles.allowedTree(tree)) throw new IllegalArgumentException("permission");
            this.tree = tree;
            this.writable = writable;
            String[] parts = DocumentsContract.getTreeDocumentId(tree).split(":", 2);
            this.base = (parts[0].equalsIgnoreCase("primary") ? primaryPath : "/storage/" + parts[0]) + "/" + parts[1];
        }
    }
    interface Grants { List<Grant> current() throws Exception; }
    interface Connection { boolean active(); }
    private final ContentResolver resolver;
    private final Grants grants;
    private final Connection connection;
    private final File cache;
    private Transfer transfer;
    private long until;

    PathDocuments(ContentResolver resolver, Grants grants, Connection connection, File cache) throws IOException {
        this.resolver = resolver; this.grants = grants; this.connection = connection; this.cache = cache;
        if (!cache.isDirectory() && !cache.mkdirs()) throw new IOException("io");
        File[] stale = cache.listFiles();
        if (stale != null) for (File file : stale) {
            if (file.getName().matches("part-[A-Za-z0-9-]+\\.tmp") && file.isFile() && !java.nio.file.Files.isSymbolicLink(file.toPath())) file.delete();
        }
    }
    private static final class Target {
        Grant grant;
        String parent, name, id, path;
        Uri uri;
    }
    private static final class Transfer {
        String id, path, operation, revision, tree;
        File file;
        long size, expires;
    }
    private static final class Failure extends IOException {
        Failure(String code) { super(code); }
    }
    private void alive() throws IOException {
        if (!connection.active() || Thread.currentThread().isInterrupted() || System.currentTimeMillis() >= until) throw new Failure("io");
    }
    private void discard() {
        if (transfer != null) { transfer.file.delete(); transfer = null; }
    }
    void expire() { if (transfer != null && transfer.expires <= System.currentTimeMillis()) discard(); }
    @Override public void close() { discard(); }
    private File scratch() throws IOException { return File.createTempFile("part-", ".tmp", cache); }

    private static boolean safePart(String name) {
        return !name.isEmpty() && name.length() <= 255 && !name.startsWith(".") && !name.endsWith(".") && !name.endsWith(" ") &&
            !name.matches("(?is).*[<>:\"|?*\\\\/\\p{Cntrl}\\u061c\\u200e\\u200f\\u202a-\\u202e\\u2066-\\u2069].*");
    }
    private String child(Grant grant, String parent, String name, boolean folder) throws Exception {
        Uri uri = DocumentsContract.buildChildDocumentsUriUsingTree(grant.tree, parent);
        String found = null;
        String[] fields = { Document.COLUMN_DISPLAY_NAME, Document.COLUMN_DOCUMENT_ID, Document.COLUMN_MIME_TYPE };
        try (Cursor rows = resolver.query(uri, fields, null, null, null)) {
            if (rows == null) throw new Failure("io");
            while (rows.moveToNext()) {
                alive();
                if (!name.equals(rows.getString(0))) continue;
                String id = rows.getString(1);
                if (found != null || !id.equals(parent + "/" + name) || folder != Document.MIME_TYPE_DIR.equals(rows.getString(2))) throw new Failure("permission");
                found = id;
            }
        }
        return found;
    }
    private Target resolve(String requested, boolean writing) throws Exception {
        List<Grant> allowed = grants.current();
        if (requested == null || requested.isEmpty() || requested.length() > 1024) throw new Failure("permission");
        String value = requested;
        if (value.startsWith("/sdcard/")) {
            for (Grant grant : allowed) {
                String id = DocumentsContract.getTreeDocumentId(grant.tree);
                if (id.startsWith("primary:")) {
                    value = grant.base.substring(0, grant.base.length() - id.substring(8).length()) + value.substring(8);
                    break;
                }
            }
        }
        if (!value.startsWith("/")) {
            if (allowed.size() != 1) throw new Failure(allowed.isEmpty() ? "permission" : "ambiguous");
            value = allowed.get(0).base + "/" + value;
        }
        Grant matched = null;
        for (Grant g : allowed) {
            if (value.startsWith(g.base + "/") && (matched == null || g.base.length() > matched.base.length())) matched = g;
        }
        if (matched == null || (writing && !matched.writable)) throw new Failure("permission");
        String[] parts = value.substring(matched.base.length()+1).split("/", -1);
        String parent = DocumentsContract.getTreeDocumentId(matched.tree);
        for (int i = 0; i < parts.length; i++) {
            if (!safePart(parts[i])) throw new Failure("permission");
            if (i < parts.length-1) {
                parent = child(matched, parent, parts[i], true);
                if (parent == null) throw new Failure("missing");
            }
        }
        Target target = new Target();
        target.grant = matched; target.parent = parent; target.name = parts[parts.length-1]; target.path = value;
        if (writing && target.name.toLowerCase(Locale.ROOT).endsWith(".apk")) throw new Failure("permission");
        target.id = child(matched, parent, target.name, false);
        if (target.id != null) target.uri = DocumentsContract.buildDocumentUriUsingTree(matched.tree, target.id);
        return target;
    }
    private static String hex(byte[] bytes) {
        StringBuilder text = new StringBuilder(bytes.length*2);
        for (byte b : bytes) { text.append(Character.forDigit((b & 255) >>> 4,16)); text.append(Character.forDigit(b & 15,16)); }
        return text.toString();
    }
    private static String revision(Target t, String hash) throws Exception {
        return hex(MessageDigest.getInstance("SHA-256").digest((t.grant.tree + "\n" + t.id + "\n" + hash).getBytes(StandardCharsets.UTF_8)));
    }
    private static final class Scanned {
        String hash; long size; byte[] page;
    }
    private Scanned scan(InputStream source, OutputStream copy, long offset, int length) throws Exception {
        if (source == null) throw new Failure("io");
        MessageDigest hash = MessageDigest.getInstance("SHA-256");
        byte[] block = new byte[BLOCK];
        ByteArrayOutputStream page = new ByteArrayOutputStream(length);
        long pos = 0;
        try (InputStream input = source) {
            int used;
            while ((used = input.read(block)) != -1) {
                alive();
                if (used == 0) throw new Failure("io");
                hash.update(block,0,used);
                if (copy != null) copy.write(block,0,used);
                long start = Math.max(pos,offset), end = Math.min(pos + used, offset > Long.MAX_VALUE - length ? Long.MAX_VALUE : offset + length);
                if (end > start) page.write(block, (int)(start-pos), (int)(end-start));
                pos += used;
            }
        }
        if (offset > pos) throw new Failure("missing");
        Scanned r = new Scanned(); r.hash=hex(hash.digest()); r.size=pos; r.page=page.toByteArray();
        return r;
    }
    private JSONObject read(Target target, JSONObject job) throws Exception {
        if (target.uri == null) throw new Failure("missing");
        long offset = job.getLong("offset"); int length=job.getInt("length");
        if (offset < 0 || length < 0 || length > BLOCK) throw new Failure("io");
        Scanned result = scan(resolver.openInputStream(target.uri), null, offset, length);
        if (!target.id.equals(child(target.grant,target.parent,target.name,false))) throw new Failure("changed");
        String ver = revision(target,result.hash);
        if (job.has("revision") && !ver.equals(job.getString("revision"))) throw new Failure("changed");
        return new JSONObject().put("name",target.name).put("size",result.size).put("revision",ver)
            .put("data",Base64.encodeToString(result.page,Base64.NO_WRAP));
    }
    private void copy(InputStream in, OutputStream out, long size, boolean restoring, byte[] block) throws Exception {
        while (size > 0) {
            if (!restoring) alive();
            int used = in.read(block,0,(int)Math.min((long)block.length,size));
            if (used <= 0) throw new Failure("io");
            out.write(block,0,used); size -= used;
        }
    }
    private interface MatchConsumer {
        void accept(long offset, long number) throws Exception;
    }
    private static final class MatchScan {
        long bytes;
        long matches;
    }

    private MatchScan scanMatches(InputStream source, byte[] needle, boolean overlapping,
                                  MessageDigest digest, MatchConsumer onMatch) throws Exception {
        if (source == null) throw new Failure("io");
        try (InputStream in = source) {
            return findMatches(in, needle, overlapping, digest, onMatch);
        }
    }

    private MatchScan findMatches(InputStream in, byte[] needle, boolean overlapping,
                                  MessageDigest digest, MatchConsumer onMatch) throws Exception {
        if (needle.length == 0 || needle.length > BLOCK) throw new Failure("match");
        int[] prefix = new int[needle.length];
        for (int i = 1, j = 0; i < needle.length; i++) {
            while (j > 0 && needle[i] != needle[j]) j = prefix[j - 1];
            if (needle[i] == needle[j]) j++;
            prefix[i] = j;
        }
        MatchScan scan = new MatchScan();
        int matched = 0, used;
        byte[] block = new byte[BLOCK];
        while ((used = in.read(block)) != -1) {
            alive();
            if (used == 0) throw new Failure("io");
            if (digest != null) digest.update(block, 0, used);
            for (int i = 0; i < used; i++) {
                while (matched > 0 && block[i] != needle[matched]) matched = prefix[matched - 1];
                if (block[i] == needle[matched]) matched++;
                if (matched == needle.length) {
                    scan.matches++;
                    if (onMatch != null) onMatch.accept(scan.bytes + i + 1 - matched, scan.matches);
                    matched = overlapping ? prefix[matched - 1] : 0;
                }
            }
            // ممکنه نیمهٔ یک کلمهٔ فارسی توی بلوک بعد باشه. matched رو بین دو بار خوندن نگه دار.
            scan.bytes += used;
        }
        return scan;
    }

    private JSONObject countMatches(Target target, JSONObject job) throws Exception {
        if (target.uri == null) throw new Failure("missing");
        byte[] needle = Base64.decode(job.getString("before"), Base64.NO_WRAP);
        MessageDigest digest = MessageDigest.getInstance("SHA-256");
        MatchScan scan = scanMatches(resolver.openInputStream(target.uri), needle, false, digest, null);
        if (!target.id.equals(child(target.grant, target.parent, target.name, false))) throw new Failure("changed");
        String version = revision(target, hex(digest.digest()));
        if (job.has("revision") && !version.equals(job.getString("revision"))) throw new Failure("changed");
        return new JSONObject().put("matches", scan.matches).put("size", scan.bytes).put("revision", version);
    }

    private long buildEdit(File backup, File patch, JSONObject job, boolean bulk) throws Exception {
        byte[] before = Base64.decode(job.getString("before"), Base64.NO_WRAP);
        byte[] after = Base64.decode(job.getString("after"), Base64.NO_WRAP);
        if (after.length > BLOCK || Arrays.equals(before, after)) throw new Failure("match");
        if (bulk && !job.optString("revision", "").matches("[a-f0-9]{64}")) throw new Failure("changed");
        long expected = bulk ? job.getLong("expectedMatches") : 1;
        if (expected < 1) throw new Failure("count");
        String mismatch = bulk ? "count" : "match";
        byte[] buffer = new byte[BLOCK];
        try (FileInputStream original = new FileInputStream(backup);
             OutputStream output = new BufferedOutputStream(new FileOutputStream(patch), BLOCK)) {
            MatchScan scan = scanMatches(new FileInputStream(backup), before, !bulk, null, (offset, number) -> {
                if (number > expected) throw new Failure(mismatch);
                copy(original, output, offset - original.getChannel().position(), false, buffer);
                output.write(after);
                original.getChannel().position(offset + before.length);
            });
            if (scan.matches != expected) throw new Failure(mismatch);
            copy(original, output, backup.length() - original.getChannel().position(), false, buffer);
            return scan.matches;
        }
    }
    private void sendFile(File file, Uri uri, boolean restoring) throws Exception {
        try (InputStream in=new FileInputStream(file); OutputStream out=resolver.openOutputStream(uri,"wt")) {
            if (out==null) throw new Failure("io");
            copy(in, out, file.length(), restoring, new byte[BLOCK]);
            out.flush();
        }
    }
    private JSONObject commit(Target target, JSONObject job, File staged) throws Exception {
        String op=job.getString("operation");
        boolean create=op.equals("create");
        if (create && target.uri!=null) throw new Failure("exists");
        if (!create && target.uri==null) throw new Failure("missing");
        File backup=scratch(), patch=null;
        boolean touched=false, created=false;
        try {
            String oldHash=null;
            if (!create) {
                try (OutputStream out=new FileOutputStream(backup)) { oldHash=scan(resolver.openInputStream(target.uri),out,0,0).hash; }
                if (job.has("revision") && !revision(target,oldHash).equals(job.getString("revision"))) throw new Failure("changed");
            }
            boolean bulk = op.equals("replace_all");
            long replacements = 0;
            if (op.equals("edit") || bulk) {
                patch = scratch();
                replacements = buildEdit(backup, patch, job, bulk);
                staged = patch;
            }
            Scanned intended=scan(new FileInputStream(staged),null,0,0);
            Target current=resolve(target.path,true);
            if (!current.grant.tree.equals(target.grant.tree) || !Objects.equals(current.id,target.id)) throw new Failure("changed");
            alive();
            if (create) {
                Uri parent=DocumentsContract.buildDocumentUriUsingTree(target.grant.tree,target.parent);
                target.uri=DocumentsContract.createDocument(resolver,parent,"application/octet-stream",target.name);
                if (target.uri==null) throw new Failure("io");
                target.id=DocumentsContract.getDocumentId(target.uri);
                created=true;
                if (!target.id.equals(target.parent+"/"+target.name)) throw new Failure("exists");
            } else if (!scan(resolver.openInputStream(target.uri),null,0,0).hash.equals(oldHash)) throw new Failure("changed");
            alive();
            touched=true; sendFile(staged,target.uri,false);
            Scanned checked=scan(resolver.openInputStream(target.uri),null,0,0);
            if (!checked.hash.equals(intended.hash) || !target.id.equals(child(target.grant,target.parent,target.name,false))) throw new Failure("io");
            JSONObject receipt = new JSONObject().put("committed", true)
                .put("size", checked.size).put("revision", revision(target, checked.hash));
            if (bulk) receipt.put("replacements", replacements);
            return receipt;
        } catch (Exception e) {
            if (touched || created) {
                try {
                    if (created) { if (!DocumentsContract.deleteDocument(resolver,target.uri)) throw new Failure("unknown"); }
                    else sendFile(backup,target.uri,true);
                } catch (Exception restore) { throw new Failure("unknown"); }
            }
            throw e;
        } finally { backup.delete(); if (patch!=null) patch.delete(); }
    }
    private JSONObject write(Target target, JSONObject job) throws Exception {
        String op=job.getString("operation"), ver=job.optString("revision","");
        if (op.equals("edit") || op.equals("replace_all")) return commit(target,job,null);
        if (!op.equals("create") && !op.equals("replace") && !op.equals("cancel")) throw new Failure("permission");
        if (op.equals("replace") && !ver.matches("[a-f0-9]{64}")) throw new Failure("changed");
        Transfer t=transfer;
        if (job.has("transferId")) {
            if (t==null || !t.id.equals(job.getString("transferId")) || !t.path.equals(target.path) || !t.tree.equals(target.grant.tree.toString())) throw new Failure("transfer");
            if (op.equals("cancel")) { discard(); return new JSONObject().put("cancelled",true).put("committed",false); }
            if (!t.operation.equals(op) || !t.revision.equals(ver)) throw new Failure("transfer");
        } else if (t!=null) throw new Failure("busy");
        if (op.equals("cancel")) throw new Failure("transfer");
        long offset=job.getLong("offset"); boolean last=job.getBoolean("final");
        byte[] bytes=Base64.decode(job.getString("data"),Base64.NO_WRAP);
        if (offset<0 || bytes.length>BLOCK || (!last && bytes.length==0)) throw new Failure("transfer");
        if (t==null) {
            if (offset!=0) throw new Failure("transfer");
            t=new Transfer(); t.id=UUID.randomUUID().toString(); t.file=scratch(); t.tree=target.grant.tree.toString();
            t.path=target.path; t.operation=op; t.revision=ver; transfer=t;
        }
        t.expires=System.currentTimeMillis()+30*60_000L;
        try (RandomAccessFile f=new RandomAccessFile(t.file,"rw")) {
            if (offset==t.size) {
                try { f.seek(offset); f.write(bytes); f.getFD().sync(); }
                catch (IOException error) { f.setLength(t.size); throw error; }
                t.size+=bytes.length;
            } else {
                if (offset+bytes.length!=t.size || last) throw new Failure("transfer");
                byte[] prev=new byte[bytes.length]; f.seek(offset); f.readFully(prev);
                if (!Arrays.equals(prev,bytes)) throw new Failure("transfer");
            }
        }
        if (!last) return new JSONObject().put("committed",false).put("transferId",t.id).put("nextOffset",t.size);
        try { return commit(target,job,t.file); } finally { discard(); }
    }
    JSONObject run(JSONObject job) throws Exception {
        try {
            expire(); until=job.getLong("until"); alive();
            String op=job.getString("operation"); JSONObject result;
            if (op.equals("folders")) {
                JSONArray rows=new JSONArray();
                for (Grant g:grants.current()) rows.put(new JSONObject().put("path",g.base).put("writable",g.writable));
                result=new JSONObject().put("folders",rows);
            } else {
                boolean readOnly = op.equals("read") || op.equals("count_matches");
                Target target = resolve(job.getString("path"), !readOnly);
                if (op.equals("read")) result = read(target, job);
                else if (op.equals("count_matches")) result = countMatches(target, job);
                else result = write(target, job);
            }
            return new JSONObject().put("status","done").put("result",result);
        } catch (Exception error) {
            String code=error instanceof Failure ? error.getMessage() : "io";
            return new JSONObject().put("status",code.equals("unknown") ? "unknown" : "failed").put("code",code.equals("unknown") ? "io" : code);
        }
    }
}
