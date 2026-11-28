package io.godpouri.companion;

import android.content.ContentResolver;
import android.net.Uri;
import android.provider.DocumentsContract;
import android.util.Base64;
import java.io.File;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.util.Arrays;
import java.util.Collections;
import java.util.UUID;
import org.json.JSONObject;

final class PathGrantSmoke {
    private static String b64(byte[] bytes) { return Base64.encodeToString(bytes,Base64.NO_WRAP); }
    private static JSONObject job(String op, String path) throws Exception {
        return new JSONObject().put("operation",op).put("path",path).put("until",System.currentTimeMillis()+90_000);
    }
    private static JSONObject done(PathDocuments docs, JSONObject job) throws Exception {
        JSONObject report=docs.run(job);
        if (!report.getString("status").equals("done")) throw new AssertionError(report.optString("code"));
        return report.getJSONObject("result");
    }
    private static void require(boolean ok) { if (!ok) throw new AssertionError("path test failed"); }
    static void verify(ContentResolver resolver, Uri tree, File cache) throws Exception {
        String nonce=UUID.randomUUID().toString(), name="godpouri-qa-"+nonce+".txt", newName="godpouri-new-"+nonce+".txt";
        String treeId=DocumentsContract.getTreeDocumentId(tree);
        Uri parent=DocumentsContract.buildDocumentUriUsingTree(tree,treeId);
        Uri fixture=DocumentsContract.createDocument(resolver,parent,"text/plain",name);
        if (fixture==null) throw new AssertionError();
        Uri created=null;
        boolean[] writable={true};
        try (PathDocuments docs=new PathDocuments(resolver,()->Collections.singletonList(new PathDocuments.Grant(tree,"/storage/emulated/0",writable[0])),()->true,cache)) {
            byte[] fill=new byte[65534]; Arrays.fill(fill,(byte)'a');
            byte[] needle="عبارت قبلی".getBytes(StandardCharsets.UTF_8), replacement="عبارت تازه".getBytes(StandardCharsets.UTF_8);
            try (OutputStream out=resolver.openOutputStream(fixture,"wt")) {
                if (out==null) throw new AssertionError();
                out.write(fill); out.write(needle);
                for (int i=0;i<32;i++) out.write(fill);
            }
            String path="/sdcard/"+treeId.substring(treeId.indexOf(':')+1)+"/"+name;
            JSONObject page=done(docs,job("read",path).put("offset",0).put("length",48000));
            require(page.getLong("size")>2_000_000 && Base64.decode(page.getString("data"),Base64.NO_WRAP).length==48000);
            JSONObject edited=done(docs,job("edit",path).put("revision",page.getString("revision")).put("before",b64(needle)).put("after",b64(replacement)));
            require(edited.getBoolean("committed"));
            JSONObject stale=docs.run(job("replace",name).put("revision",page.getString("revision")).put("offset",0).put("data",b64(needle)).put("final",true));
            require(stale.getString("code").equals("changed"));
            int rows = 4096;
            String oldLine = "status: 'draft'\n";
            String newLine = "وضعیت: 'نهایی'\n";
            byte[] oldBytes = oldLine.getBytes(StandardCharsets.UTF_8);
            byte[] newBytes = newLine.getBytes(StandardCharsets.UTF_8);
            try (OutputStream out = resolver.openOutputStream(fixture, "wt")) {
                if (out == null) throw new AssertionError();
                out.write(fill);
                for (int i = 0; i < rows; i++) out.write(oldBytes);
            }
            JSONObject count = done(docs, job("count_matches", path).put("before", b64(oldBytes)));
            require(count.getLong("matches") == rows);
            JSONObject sweep = job("replace_all", path).put("before", b64(oldBytes)).put("after", b64(newBytes))
                .put("revision", count.getString("revision")).put("expectedMatches", rows + 1);
            require(docs.run(sweep).getString("code").equals("count"));
            require(done(docs, job("read", path).put("offset", 0).put("length", 0))
                .getString("revision").equals(count.getString("revision")));
            sweep.put("expectedMatches", rows);
            JSONObject changed = done(docs, sweep);
            require(changed.getLong("replacements") == rows && changed.getBoolean("committed"));
            long end = changed.getLong("size") - newBytes.length;
            JSONObject lastLine = done(docs, job("read", path).put("revision", changed.getString("revision"))
                .put("offset", end).put("length", newBytes.length));
            require(Arrays.equals(newBytes, Base64.decode(lastLine.getString("data"), Base64.NO_WRAP)));
            require(done(docs, job("count_matches", path).put("before", b64(newBytes))).getLong("matches") == rows);
            require(docs.run(sweep).getString("code").equals("changed"));
            writable[0]=false;
            require(docs.run(job("edit",path).put("before",b64(needle)).put("after",b64(replacement))).getString("code").equals("permission"));
            writable[0]=true;
            JSONObject first=done(docs,job("create",newName).put("offset",0).put("final",false).put("data",b64(fill)));
            require(!first.getBoolean("committed"));
            require(docs.run(job("read",newName).put("offset",0).put("length",0)).getString("code").equals("missing"));
            JSONObject second=done(docs,job("create",newName).put("offset",first.getLong("nextOffset")).put("transferId",first.getString("transferId")).put("final",true).put("data",b64(fill)));
            require(second.getBoolean("committed") && second.getLong("size")==fill.length*2L);
            created=DocumentsContract.buildDocumentUriUsingTree(tree,treeId+"/"+newName);
            JSONObject part=done(docs,job("replace",newName).put("revision",second.getString("revision")).put("offset",0).put("data",b64(needle)).put("final",false));
            require(done(docs,job("cancel",newName).put("transferId",part.getString("transferId"))).getBoolean("cancelled"));
            require(done(docs,job("read",newName).put("offset",0).put("length",0)).getString("revision").equals(second.getString("revision")));
        } finally {
            // اسم هر دو فایل مال همین اجرای تسته. محتوای بقیهٔ پوشه رو دست نزن.
            DocumentsContract.deleteDocument(resolver,fixture);
            if (created!=null) DocumentsContract.deleteDocument(resolver,created);
        }
    }
}
