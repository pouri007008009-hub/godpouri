package io.godpouri.companion;

import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.UriPermission;
import android.net.Uri;
import android.os.Environment;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import org.json.JSONArray;
import org.json.JSONObject;

final class FolderPermissions {
    private final Context context;
    private final SharedPreferences prefs;

    FolderPermissions(Context context) {
        this.context = context;
        prefs = context.getSharedPreferences("godpouri-folders", Context.MODE_PRIVATE);
    }
    private JSONArray saved(String origin) throws Exception {
        return new JSONArray(prefs.getString("folders:" + origin, "[]"));
    }
    List<PathDocuments.Grant> forSite(String origin) throws Exception {
        JSONArray stored = saved(origin);
        List<PathDocuments.Grant> result = new ArrayList<>();
        List<UriPermission> current = context.getContentResolver().getPersistedUriPermissions();
        String primary = Environment.getExternalStorageDirectory().getAbsolutePath();
        for (int i = 0; i < stored.length(); i++) {
            JSONObject item = stored.getJSONObject(i);
            Uri tree = Uri.parse(item.getString("tree"));
            if (!PhoneFiles.allowedTree(tree)) continue;
            for (UriPermission permission : current) {
                if (!tree.equals(permission.getUri()) || !permission.isReadPermission()) continue;
                boolean writable = item.getBoolean("write") && permission.isWritePermission();
                result.add(new PathDocuments.Grant(tree, primary, writable));
                break;
            }
        }
        return result;
    }
    void change(String origin, Uri tree, Boolean writable) throws Exception {
        JSONArray old = saved(origin);
        JSONArray next = new JSONArray();
        for (int i = 0; i < old.length(); i++) {
            JSONObject row = old.getJSONObject(i);
            if (!row.getString("tree").equals(tree.toString())) next.put(row);
        }
        if (writable != null) next.put(new JSONObject().put("tree", tree.toString()).put("write", writable));
        if (next.length() > 64 || !prefs.edit().putString("folders:" + origin, next.toString()).commit()) {
            throw new java.io.IOException();
        }
    }
    int requiredFlags(Uri tree) {
        int flags = 0;
        // یک پوشه ممکنه توی دو سایت ثبت شده باشه. مجوز نوشتن رو وقتی آزاد کن که آخرین سایت هم ازش گذشت.
        for (Map.Entry<String, ?> entry : prefs.getAll().entrySet()) {
            if (!entry.getKey().startsWith("folders:") || !(entry.getValue() instanceof String)) continue;
            try {
                JSONArray rows = new JSONArray((String) entry.getValue());
                for (int i = 0; i < rows.length(); i++) {
                    JSONObject row = rows.getJSONObject(i);
                    if (!tree.toString().equals(row.getString("tree"))) continue;
                    flags |= Intent.FLAG_GRANT_READ_URI_PERMISSION;
                    if (row.getBoolean("write")) flags |= Intent.FLAG_GRANT_WRITE_URI_PERMISSION;
                }
            } catch (Exception damagedSettings) {
                return Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_GRANT_WRITE_URI_PERMISSION;
            }
        }
        return flags;
    }
    String lastOrigin() { return prefs.getString("last-origin",""); }
    String legacyTree() { return prefs.getString("legacy-tree",""); }
    void setLegacy(Uri tree) { prefs.edit().putString("legacy-tree",tree.toString()).apply(); }
    void rememberOrigin(String site) { prefs.edit().putString("last-origin",site).apply(); }
}
