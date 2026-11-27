// این کد مال گادپوریه — انتخاب پوشه و روشن‌بودن پل باید جلوی چشم صاحب گوشی باشد.
package io.godpouri.companion;

import android.Manifest;
import android.app.Activity;
import android.content.Intent;
import android.content.UriPermission;
import android.content.pm.PackageManager;
import android.graphics.Typeface;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.provider.DocumentsContract;
import android.text.InputType;
import android.view.View;
import android.view.WindowManager;
import android.widget.Button;
import android.widget.CheckBox;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;
import java.util.function.Consumer;

public final class MainActivity extends Activity {
    private static final int PICK_FOLDER = 41;
    private static final int NOTIFICATIONS = 42;
    private static final int READ = Intent.FLAG_GRANT_READ_URI_PERMISSION;
    private static final int WRITE = Intent.FLAG_GRANT_WRITE_URI_PERMISSION;
    private final Handler handler = new Handler(Looper.getMainLooper());
    private final Runnable refresh = new Runnable() {
        @Override public void run() {
            renderState();
            handler.postDelayed(this, 1000);
        }
    };
    private Uri folder;
    private EditText site;
    private EditText key;
    private EditText token;
    private TextView status;
    private TextView selection;
    private CheckBox writable;
    private Button pick;
    private Button start;
    private Button stop;
    private String shownServiceStatus;

    @Override
    public void onCreate(Bundle state) {
        super.onCreate(state);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_SECURE);
        for (UriPermission permission : getContentResolver().getPersistedUriPermissions()) {
            if (permission.isReadPermission() && PhoneFiles.allowedTree(permission.getUri())) folder = permission.getUri();
        }
        ScrollView scroll = new ScrollView(this);
        LinearLayout body = new LinearLayout(this);
        body.setOrientation(LinearLayout.VERTICAL);
        body.setLayoutDirection(View.LAYOUT_DIRECTION_RTL);
        int gap = Math.round(20 * getResources().getDisplayMetrics().density);
        body.setPadding(gap, gap, gap, gap);
        body.setOnApplyWindowInsetsListener((view, insets) -> {
            view.setPadding(gap + insets.getSystemWindowInsetLeft(), gap + insets.getSystemWindowInsetTop(),
                gap + insets.getSystemWindowInsetRight(), gap + insets.getSystemWindowInsetBottom());
            return insets;
        });
        scroll.addView(body);
        setContentView(scroll);

        TextView title = line(body, "godpouri روی اندروید");
        title.setTextSize(26);
        title.setTypeface(null, Typeface.BOLD);
        line(body, "یک پوشه انتخاب کن و با نشانی Site خصوصی خودت وصل شو.");
        site = field(body, "نشانی Site خصوصی", false);
        key = field(body, "کلید اتصال اندروید", true);
        token = field(body, "توکن دسترسی Site", true);
        pick = button(body, "انتخاب پوشه", view -> chooseFolder());
        selection = line(body, "");
        writable = new CheckBox(this);
        writable.setText("در این نشست جابه‌جایی و حذف یک فایل مجاز باشد");
        body.addView(writable);
        line(body, "هر تغییر تأیید جداگانه در مرورگر می‌خواهد. حذف دائمی است.");
        start = button(body, "اتصال گوشی", view -> connect());
        stop = button(body, "قطع اتصال", view -> {
            stopService(new Intent(this, BridgeService.class));
            BridgeService.status = "اتصال با درخواست شما قطع شد.";
            renderState();
        });
        status = line(body, "");
        status.setAccessibilityLiveRegion(View.ACCESSIBILITY_LIVE_REGION_POLITE);
        updateFolderLabel();
        renderState();
    }

    private EditText field(LinearLayout body, String label, boolean secret) {
        TextView title = line(body, label);
        EditText field = new EditText(this);
        field.setId(View.generateViewId());
        title.setLabelFor(field.getId());
        field.setSingleLine(true);
        field.setTextDirection(View.TEXT_DIRECTION_LTR);
        field.setInputType(InputType.TYPE_CLASS_TEXT | (secret ? InputType.TYPE_TEXT_VARIATION_PASSWORD : InputType.TYPE_TEXT_VARIATION_URI));
        field.setSaveEnabled(!secret);
        body.addView(field);
        return field;
    }

    private static TextView line(LinearLayout body, String label) {
        TextView view = new TextView(body.getContext());
        view.setText(label);
        view.setTextSize(16);
        body.addView(view);
        return view;
    }

    private static Button button(LinearLayout body, String title, Consumer<View> listener) {
        Button button = new Button(body.getContext());
        button.setAllCaps(false);
        button.setText(title);
        button.setOnClickListener(listener::accept);
        body.addView(button);
        return button;
    }

    private void chooseFolder() {
        Intent picker = new Intent(Intent.ACTION_OPEN_DOCUMENT_TREE);
        picker.addFlags(READ | WRITE | Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION | Intent.FLAG_GRANT_PREFIX_URI_PERMISSION);
        startActivityForResult(picker, PICK_FOLDER);
    }

    @Override
    protected void onActivityResult(int code, int result, Intent data) {
        super.onActivityResult(code, result, data);
        if (code != PICK_FOLDER || result != RESULT_OK || data == null) return;
        Uri chosen = data.getData();
        if (!PhoneFiles.allowedTree(chosen)) {
            status.setText("یک زیرپوشهٔ حافظهٔ داخلی یا کارت حافظه را انتخاب کن.");
            return;
        }
        try {
            int flags = data.getFlags() & (READ | WRITE);
            if ((flags & READ) == 0) throw new SecurityException();
            getContentResolver().takePersistableUriPermission(chosen, flags);
            // گادپوری: با عوض‌شدن پوشه، مجوز پوشهٔ قبلی را پس بده.
            for (UriPermission permission : getContentResolver().getPersistedUriPermissions()) {
                if (permission.getUri().equals(chosen)) continue;
                int oldFlags = (permission.isReadPermission() ? READ : 0) | (permission.isWritePermission() ? WRITE : 0);
                if (oldFlags != 0) getContentResolver().releasePersistableUriPermission(permission.getUri(), oldFlags);
            }
            folder = chosen;
            BridgeService.status = "";
            updateFolderLabel();
        } catch (SecurityException error) {
            status.setText("اندروید مجوز این پوشه را نداد.");
        }
    }

    private void updateFolderLabel() {
        if (folder == null) selection.setText("هنوز پوشه‌ای انتخاب نشده است.");
        else {
            String id = DocumentsContract.getTreeDocumentId(folder);
            selection.setText("پوشهٔ انتخابی  " + id.substring(Math.max(id.lastIndexOf(':'), id.lastIndexOf('/')) + 1));
        }
    }

    private void connect() {
        if (folder == null) { status.setText("اول پوشه را انتخاب کن."); return; }
        String origin;
        try { origin = BridgeService.origin(site.getText().toString()).toString(); }
        catch (IllegalArgumentException error) { status.setText("نشانی HTTPS سایت خصوصی را بررسی کن."); return; }
        String bridgeKey = key.getText().toString().trim();
        String hostToken = token.getText().toString().trim();
        if (!bridgeKey.matches("[a-f0-9]{64}") || !hostToken.matches("[A-Za-z0-9_-]{20,160}")) {
            status.setText("کلید اندروید یا توکن Site معتبر نیست.");
            return;
        }
        if (writable.isChecked() && getContentResolver().getPersistedUriPermissions().stream()
            .noneMatch(permission -> permission.getUri().equals(folder) && permission.isWritePermission())) {
            status.setText("اندروید برای این پوشه مجوز نوشتن نداده است.");
            return;
        }
        if (Build.VERSION.SDK_INT >= 33 && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(new String[]{Manifest.permission.POST_NOTIFICATIONS}, NOTIFICATIONS);
            return;
        }
        Intent intent = new Intent(this, BridgeService.class)
            .putExtra("site", origin).putExtra("key", bridgeKey).putExtra("token", hostToken)
            .putExtra("folder", folder.toString()).putExtra("writable", writable.isChecked());
        try {
            startForegroundService(intent);
            key.setText("");
            token.setText("");
            status.setText("در حال شروع اتصال…");
        } catch (RuntimeException error) {
            status.setText("اندروید اجازهٔ شروع اتصال را نداد.");
        }
    }

    @Override
    public void onRequestPermissionsResult(int code, String[] permissions, int[] grantResults) {
        super.onRequestPermissionsResult(code, permissions, grantResults);
        if (code != NOTIFICATIONS) return;
        if (grantResults.length > 0 && grantResults[0] == PackageManager.PERMISSION_GRANTED) connect();
        else status.setText("برای اتصال، مجوز اعلان فعال‌بودن پل لازم است.");
    }

    private void renderState() {
        boolean active = BridgeService.running;
        pick.setEnabled(!active);
        start.setEnabled(!active);
        stop.setEnabled(active);
        writable.setEnabled(!active);
        String next = BridgeService.status;
        if (!next.equals(shownServiceStatus)) {
            shownServiceStatus = next;
            status.setText(next);
        }
    }

    @Override protected void onResume() { super.onResume(); handler.post(refresh); }
    @Override protected void onPause() { handler.removeCallbacks(refresh); super.onPause(); }
}
