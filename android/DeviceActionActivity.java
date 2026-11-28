package io.godpouri.companion;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.ComponentName;
import android.content.Intent;
import android.content.pm.ResolveInfo;
import android.net.Uri;
import android.os.Bundle;
import android.provider.DocumentsContract;
import android.util.Base64;
import android.view.WindowManager;
import android.widget.TextView;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.List;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import org.json.JSONArray;
import org.json.JSONObject;

public final class DeviceActionActivity extends Activity {
    private static final int SOURCE = 1;
    private static final int SOURCE_FOLDER = 2;
    private static final int TARGET_FOLDER = 3;
    private final ExecutorService io = Executors.newSingleThreadExecutor();
    private BridgeService.Pending request;
    private DeviceDocuments files;
    private Uri source, sourceFolder, destination;
    private String operation;
    private TextView status;
    private boolean committing;
    private boolean pickerOpen;
    private boolean selectionReady;

    @Override
    public void onCreate(Bundle state) {
        super.onCreate(state);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_SECURE);
        request = BridgeService.pending;
        if (request == null || !request.live() || !request.id.equals(getIntent().getStringExtra("id"))) {
            finish();
            return;
        }
        files = new DeviceDocuments(getContentResolver(), request);
        request.result.thenRun(() -> runOnUiThread(this::finish));
        operation = request.job.optString("operation");
        status = new TextView(this);
        status.setTextDirection(android.view.View.TEXT_DIRECTION_RTL);
        status.setPadding(32, 48, 32, 32);
        setContentView(status);
        status.setText("درخواست چت برای این گوشی");
        // بعد از چرخش، اجرای تأییدشده هنوز دست درخواست قبلیه. این پنجره فقط منتظر رسیدش می‌مونه.
        if (request.inProgress()) {
            status.setText("در حال انجام درخواست…");
            return;
        }
        if (state != null) {
            source = state.getParcelable("source");
            sourceFolder = state.getParcelable("sourceFolder");
            destination = state.getParcelable("destination");
            pickerOpen = state.getBoolean("picker");
            if (pickerOpen) return;
            if (state.getBoolean("selectionReady")) {
                prepareConfirmation();
                return;
            }
        }
        beginReview();
    }

    private void beginReview() {
        if (!request.live()) { finish(); return; }
        if (request.job.optString("category").equals("approval")) {
            String path = request.job.optString("path");
            String effect = operation.equals("delete") ? "حذف دائمی فایل" : "انتقال به " + request.job.optString("target");
            confirm("تأیید نهایی روی گوشی", path + "\n" + effect, "اجرا روی همین فایل", () -> {
                if (!request.begin()) { finish(); return; }
                committing = true;
                settle("confirmed", null);
            });
            return;
        }
        if (request.job.optString("category").equals("app")) { apps(); return; }
        String title;
        switch (operation) {
            case "list": title = "فهرست پوشه برای چت"; break;
            case "read": title = "خواندن بخشی از فایل برای چت"; break;
            case "create": title = "ساخت فایل"; break;
            case "replace": title = "جایگزینی کل محتوای فایل"; break;
            case "copy": title = "کپی فایل"; break;
            case "move": title = "انتقال فایل"; break;
            case "delete": title = "حذف دائمی فایل"; break;
            case "mkdir": title = "ساخت پوشه"; break;
            default: settle("failed", null); return;
        }
        confirm(title, request.job.optString("hint"), "انتخاب روی گوشی", () -> {
            if (operation.equals("create") || operation.equals("mkdir") || operation.equals("list")) pick(TARGET_FOLDER);
            else pick(SOURCE);
        });
    }

    private void apps() {
        Intent launcher = new Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER);
        List<ResolveInfo> items = new ArrayList<>(getPackageManager().queryIntentActivities(launcher, 0));
        items.removeIf(item -> {
            String name = item.loadLabel(getPackageManager()).toString();
            return name.isEmpty() || name.length() > 180 || name.matches(".*[\\p{Cntrl}\\u061c\\u200e\\u200f\\u202a-\\u202e\\u2066-\\u2069].*");
        });
        items.sort(Comparator.comparing(item -> item.loadLabel(getPackageManager()).toString()));
        if (operation.equals("list")) {
            confirm("فهرست برنامه‌ها", "نام برنامه‌هایی که از این حساب گوشی باز می‌شوند به چت فرستاده شود؟", "فرستادن نام‌ها", () -> {
                if (!request.begin()) { finish(); return; }
                committing = true;
                try {
                    JSONArray names = new JSONArray();
                    for (int i = 0; i < Math.min(items.size(), 250); i++) names.put(items.get(i).loadLabel(getPackageManager()).toString());
                    settle("done", new JSONObject().put("apps", names).put("truncated", items.size() > 250));
                } catch (Exception error) { settle("failed", null); }
            });
            return;
        }
        if (!operation.equals("open")) { settle("failed", null); return; }
        String[] labels = new String[items.size()];
        for (int i = 0; i < items.size(); i++) {
            ResolveInfo item = items.get(i);
            labels[i] = item.loadLabel(getPackageManager()) + "\n" + item.activityInfo.packageName;
        }
        String hint = request.job.optString("application");
        new AlertDialog.Builder(this).setTitle(hint.isEmpty() ? "کدام برنامه باز شود؟" : "پیشنهاد چت | " + hint)
            .setItems(labels, (dialog, index) -> {
                if (!request.begin()) { finish(); return; }
                committing = true;
                ResolveInfo item = items.get(index);
                try {
                    ComponentName chosen = new ComponentName(item.activityInfo.packageName, item.activityInfo.name);
                    startActivity(new Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER).setComponent(chosen));
                    settle("done", new JSONObject().put("name", item.loadLabel(getPackageManager()).toString()));
                } catch (Exception error) { settle("failed", null); }
            }).setNegativeButton("لغو", (dialog, button) -> settle("cancelled", null))
            .setOnCancelListener(dialog -> settle("cancelled", null)).show();
    }

    private void pick(int step) {
        if (!request.live()) { finish(); return; }
        Intent intent;
        if (step == SOURCE) {
            intent = new Intent(Intent.ACTION_OPEN_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE).setType("*/*");
        } else {
            intent = new Intent(Intent.ACTION_OPEN_DOCUMENT_TREE);
        }
        pickerOpen = true;
        startActivityForResult(intent, step);
    }

    @Override
    protected void onActivityResult(int step, int code, Intent data) {
        super.onActivityResult(step, code, data);
        pickerOpen = false;
        if (request == null || !request.live()) { finish(); return; }
        if (code != RESULT_OK || data == null || data.getData() == null) { settle("cancelled", null); return; }
        Uri uri = data.getData();
        if (!"content".equals(uri.getScheme())) { settle("failed", null); return; }
        if (step == SOURCE) {
            if (!DocumentsContract.isDocumentUri(this, uri)) { settle("failed", null); return; }
            source = uri;
            if (operation.equals("move") || operation.equals("delete")) {
                confirm("پوشهٔ فعلی فایل", "برای بررسی فایل، پوشه‌ای را انتخاب کن که همین فایل داخل آن است.", "انتخاب پوشه", () -> pick(SOURCE_FOLDER));
                return;
            }
            if (operation.equals("copy")) { pick(TARGET_FOLDER); return; }
        } else {
            if (!DocumentsContract.isTreeUri(uri)) { settle("failed", null); return; }
            if (step == SOURCE_FOLDER) {
                sourceFolder = uri;
                if (operation.equals("delete")) prepareConfirmation();
                else confirm("پوشهٔ مقصد", "فایل در کدام پوشه قرار بگیرد؟", "انتخاب مقصد", () -> pick(TARGET_FOLDER));
                return;
            }
            destination = uri;
        }
        prepareConfirmation();
    }

    private void prepareConfirmation() {
        selectionReady = true;
        status.setText("در حال بررسی فایل انتخابی…");
        io.execute(() -> {
            try {
                files.checkTime();
                boolean destructive = operation.equals("delete") || operation.equals("move") || operation.equals("replace");
                byte[] observed = destructive ? files.digest(source) : null;
                String name = source == null ? request.job.optString("filename", "پوشهٔ انتخابی") : files.name(source);
                String summary = name;
                if (source != null) summary += "\n" + source.getAuthority() + " | " + DocumentsContract.getDocumentId(source);
                if (destination != null) summary += "\nمقصد | " + DocumentsContract.getTreeDocumentId(destination);
                if (operation.equals("read")) summary += "\nاز بایت " + request.job.getLong("offset") + " تا حداکثر " + request.job.getInt("length") + " بایت به چت فرستاده می‌شود.";
                if (operation.equals("delete")) summary += "\nحذف دائمی است.";
                if (operation.equals("replace")) summary += "\nتمام محتوای فعلی فایل جایگزین می‌شود.";
                if (request.job.has("data")) {
                    byte[] bytes = Base64.decode(request.job.getString("data"), Base64.NO_WRAP);
                    summary += "\nاندازهٔ محتوای تازه | " + bytes.length + " بایت";
                    if (request.job.optString("encoding").equals("utf8")) {
                        summary += "\n" + new String(bytes, StandardCharsets.UTF_8);
                    } else {
                        summary += "\nBase64\n" + request.job.getString("data");
                    }
                }
                final String message = summary;
                runOnUiThread(() -> confirm("تأیید انتخاب روی گوشی", message, "انجام همین کار", () -> perform(observed)));
            } catch (Exception error) {
                runOnUiThread(() -> { if (!isDestroyed() && !isFinishing()) settle("failed", null); });
            }
        });
    }

    private void perform(byte[] observed) {
        if (!request.begin()) { finish(); return; }
        committing = true;
        status.setText("در حال انجام درخواست…");
        io.execute(() -> {
            try {
                JSONObject result = files.perform(source, sourceFolder, destination, observed);
                runOnUiThread(() -> settle("done", result));
            } catch (Exception error) { runOnUiThread(() -> settle(files.attemptedChange() ? "unknown" : "failed", null)); }
        });
    }

    private void confirm(String title, String message, String label, Runnable approved) {
        if (isFinishing() || isDestroyed() || !request.live()) { finish(); return; }
        new AlertDialog.Builder(this).setTitle(title).setMessage(DeviceDocuments.reviewText(message))
            .setPositiveButton(label, (dialog, button) -> approved.run())
            .setNegativeButton("لغو", (dialog, button) -> settle("cancelled", null))
            .setOnCancelListener(dialog -> settle("cancelled", null)).show();
    }

    private void settle(String status, JSONObject value) {
        if (request != null && (committing || !request.inProgress())) {
            try { request.result.complete(new JSONObject().put("status", status).putOpt("result", value)); }
            catch (Exception error) { request.result.completeExceptionally(error); }
        }
        finish();
    }

    @Override
    public void onBackPressed() {
        if (request != null && !request.inProgress()) settle("cancelled", null);
    }

    @Override
    protected void onSaveInstanceState(Bundle state) {
        super.onSaveInstanceState(state);
        state.putParcelable("source", source);
        state.putParcelable("sourceFolder", sourceFolder);
        state.putParcelable("destination", destination);
        state.putBoolean("picker", pickerOpen);
        state.putBoolean("selectionReady", selectionReady);
    }

    @Override
    protected void onDestroy() {
        io.shutdown();
        super.onDestroy();
    }
}
