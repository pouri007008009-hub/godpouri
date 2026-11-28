package io.godpouri.companion;

import android.app.Activity;
import android.app.Instrumentation;
import android.content.ContentResolver;
import android.content.UriPermission;
import android.net.Uri;
import android.os.Bundle;
import android.provider.DocumentsContract;
import java.io.IOException;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import org.json.JSONArray;
import org.json.JSONObject;

public final class PhoneFilesSmokeTest extends Instrumentation {
    @Override
    public void onCreate(Bundle arguments) {
        super.onCreate(arguments);
        start();
    }

    @Override
    public void onStart() {
        Bundle result = new Bundle();
        try {
            String shown = DeviceDocuments.reviewText("می‌رسد\u202eپایان\nسطر دوم");
            require(shown.equals("می‌رسد[U+202E]پایان\nسطر دوم"), "unexpected review text");
            verifyOperations();
            result.putString("stream", "\nPASS android native SAF: list, read-only, stale preview, collision, move and delete\n");
            finish(Activity.RESULT_OK, result);
        } catch (Exception | AssertionError error) {
            result.putString("stream", "\nFAIL android native SAF: " + error + "\n");
            finish(Activity.RESULT_CANCELED, result);
        }
    }

    private void verifyOperations() throws Exception {
        ContentResolver resolver = getTargetContext().getContentResolver();
        Uri tree = null;
        // این تست واقعاً فایل پاک می‌کنه. فقط همون پوشهٔ آزمایشی رو از بین مجوزهای گوشی بردار.
        for (UriPermission permission : resolver.getPersistedUriPermissions()) {
            if (permission.isReadPermission() && permission.isWritePermission() &&
                DocumentsContract.getTreeDocumentId(permission.getUri()).equals("primary:Documents/godpouri-qa")) {
                tree = permission.getUri();
            }
        }
        require(tree != null, "test folder must be granted in the Android picker");
        PathGrantSmoke.verify(resolver, tree, new java.io.File(getTargetContext().getCacheDir(),"godpouri-test-transfer"));
        PhoneFiles files = new PhoneFiles(resolver, tree, true);
        PhoneFiles readOnly = new PhoneFiles(resolver, tree, false);
        require(contains(files, "", "qa-move.txt"), "source fixture missing");
        require(contains(files, "", "Archive"), "destination fixture missing");
        rejects(readOnly, job("inspect", "delete", "qa-delete.txt", null));
        rejects(files, new JSONObject().put("kind", "list").put("path", "../"));
        rejects(files, job("inspect", "move", "qa-collision.txt", "Archive"));

        JSONObject stale = job("inspect", "delete", "qa-stale.txt", null);
        // نسخه‌ای که کاربر توی پیش‌نمایش دیده رو نگه دار، بعد فایل ساختگی رو جداگانه عوض کن.
        JSONObject inspected = files.handle(stale);
        Uri staleUri = DocumentsContract.buildDocumentUriUsingTree(tree, "primary:Documents/godpouri-qa/qa-stale.txt");
        try (OutputStream output = resolver.openOutputStream(staleUri, "wt")) {
            require(output != null, "unable to rewrite synthetic fixture");
            output.write("other".getBytes(StandardCharsets.UTF_8));
        }
        rejects(files, approved(stale, inspected));
        require(contains(files, "", "qa-stale.txt"), "stale approval removed file");

        JSONObject move = job("inspect", "move", "qa-move.txt", "Archive");
        JSONObject movePreview = files.handle(move);
        require(contains(files, "", "qa-move.txt"), "preview moved a file");
        require(files.handle(approved(move, movePreview)).getBoolean("verified"), "move failed to verify");
        require(!contains(files, "", "qa-move.txt") && contains(files, "Archive", "qa-move.txt"), "move did not change directory");

        JSONObject delete = job("inspect", "delete", "qa-delete.txt", null);
        JSONObject deletePreview = files.handle(delete);
        require(contains(files, "", "qa-delete.txt"), "preview deleted a file");
        require(files.handle(approved(delete, deletePreview)).getBoolean("verified"), "delete failed to verify");
        require(!contains(files, "", "qa-delete.txt"), "deleted file remains");
    }

    private static JSONObject job(String kind, String action, String path, String destination) throws Exception {
        return new JSONObject().put("kind", kind).put("action", action).put("path", path).putOpt("destination", destination);
    }

    private static JSONObject approved(JSONObject job, JSONObject inspected) throws Exception {
        return new JSONObject(job.toString()).put("kind", "apply").put("until", System.currentTimeMillis() + 5000)
            .put("sourceStamp", inspected.getString("sourceStamp"))
            .putOpt("destinationStamp", inspected.opt("destinationStamp"));
    }

    private static boolean contains(PhoneFiles files, String directory, String name) throws Exception {
        JSONArray results = files.handle(new JSONObject().put("kind", "list").put("path", directory)).getJSONArray("entries");
        for (int i = 0; i < results.length(); i++) {
            if (name.equals(results.getJSONObject(i).getString("name"))) return true;
        }
        return false;
    }

    private static void rejects(PhoneFiles files, JSONObject job) throws Exception {
        try {
            files.handle(job);
        } catch (IOException expected) {
            return;
        }
        throw new AssertionError("unsafe test job was accepted");
    }

    private static void require(boolean condition, String message) {
        if (!condition) throw new AssertionError(message);
    }
}
