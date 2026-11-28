package io.godpouri.companion;

import android.Manifest;
import android.app.Activity;
import android.app.AlertDialog;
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
import java.util.List;
import org.json.JSONObject;

public final class MainActivity extends Activity {
    private static final int PICK_FOLDER = 41;
    private static final int NOTIFICATIONS = 42;
    private static final int GRANT_READ = 43;
    private static final int GRANT_WRITE = 44;
    private static final int READ = Intent.FLAG_GRANT_READ_URI_PERMISSION;
    private static final int WRITE = Intent.FLAG_GRANT_WRITE_URI_PERMISSION;
    private final Handler handler = new Handler(Looper.getMainLooper());
    private final Runnable refresh = new Runnable() {
        @Override
        public void run() {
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
    private CheckBox attended;
    private Button reviewAction;
    private Button pick;
    private Button start;
    private Button stop;
    private String shownServiceStatus;
    private FolderPermissions permissions;
    private ConnectionMemory memory;
    private CheckBox remember;
    private Button manage;
    private TextView grantLabel;
    private String pickingFor;

    @Override
    public void onCreate(Bundle state) {
        super.onCreate(state);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_SECURE);
        permissions = new FolderPermissions(this);
        memory = new ConnectionMemory(this);
        if (state != null) pickingFor = state.getString("pickingFor");
        for (UriPermission permission : getContentResolver().getPersistedUriPermissions()) {
            if (permission.isReadPermission() && PhoneFiles.allowedTree(permission.getUri()) &&
                (permission.getUri().toString().equals(permissions.legacyTree()) ||
                    (permissions.legacyTree().isEmpty() && permissions.requiredFlags(permission.getUri()) == 0))) {
                folder = permission.getUri();
            }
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
        line(body, "برای کار با مسیر در چت، یک‌بار پوشه و مجوزش را انتخاب کن.");
        site = field(body, "نشانی Site خصوصی", false);
        site.setText(pickingFor == null ? permissions.lastOrigin() : pickingFor);
        key = field(body, "کلید اتصال اندروید", true);
        token = field(body, "توکن دسترسی Site", true);
        remember = new CheckBox(this);
        remember.setText("اتصال این سایت را رمز‌شده روی گوشی به خاطر بسپار");
        remember.setChecked(memory.exists());
        remember.setOnCheckedChangeListener((v,checked) -> { if (!checked) memory.clear(); });
        body.addView(remember);
        manage = button(body, "مدیریت پوشه‌های قابل دسترسی از چت", view -> manageGrants());
        grantLabel = line(body, "");
        grantLabel.setTextIsSelectable(true);
        pick = button(body, "انتخاب پوشه برای ابزارهای قدیمی گوشی", view -> chooseFolder());
        selection = line(body, "");
        writable = new CheckBox(this);
        writable.setText("انتخاب دستی و ابزارهای قدیمی در این نشست اجازهٔ ویرایش داشته باشند");
        body.addView(writable);
        attended = new CheckBox(this);
        attended.setText("درخواست فایل و برنامه را روی همین گوشی انتخاب و تأیید کنم");
        body.addView(attended);
        reviewAction = button(body, "بررسی درخواست چت", view -> {
            BridgeService.Pending request = BridgeService.pending;
            if (request != null) startActivity(new Intent(this, DeviceActionActivity.class).putExtra("id", request.id));
        });
        line(body, "در پوشهٔ قابل ویرایش، تغییر با دستور چت انجام می‌شود. برای برداشتن مجوز، اتصال را قطع کن و مدیریت پوشه‌ها را باز کن.");
        start = button(body, "اتصال گوشی", view -> connect());
        stop = button(body, "قطع اتصال", view -> {
            stopService(new Intent(this, BridgeService.class));
            BridgeService.status = "اتصال با درخواست شما قطع شد.";
            renderState();
        });
        status = line(body, "");
        status.setAccessibilityLiveRegion(View.ACCESSIBILITY_LIVE_REGION_POLITE);
        updateFolderLabel();
        updateGrants();
        renderState();
    }

    private EditText field(LinearLayout body, String label, boolean secret) {
        TextView title = line(body, label);
        EditText field = new EditText(this);
        field.setId(View.generateViewId());
        title.setLabelFor(field.getId());
        field.setSingleLine(true);
        field.setTextDirection(View.TEXT_DIRECTION_LTR);
        int variation = secret ? InputType.TYPE_TEXT_VARIATION_PASSWORD : InputType.TYPE_TEXT_VARIATION_URI;
        field.setInputType(InputType.TYPE_CLASS_TEXT | variation);
        // با چرخوندن گوشی، نشانی سایت می‌تونه برگرده. کلید و توکن رو دوباره از صاحب گوشی بگیر.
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

    private void updateGrants() {
        if (grantLabel == null) return;
        StringBuilder names = new StringBuilder();
        try {
            String origin = BridgeService.origin(site.getText().toString()).toString();
            for (PathDocuments.Grant grant : permissions.forSite(origin)) {
                if (names.length() > 0) names.append('\n');
                names.append(grant.base).append(grant.writable ? "  |  خواندن و ویرایش" : "  |  فقط خواندن");
            }
        } catch (Exception ignored) {}
        grantLabel.setText(names.length() == 0 ? "هنوز پوشه‌ای برای کار با مسیر ثبت نشده." : names.toString());
    }

    private void manageGrants() {
        try {
            String origin = BridgeService.origin(site.getText().toString()).toString();
            List<PathDocuments.Grant> grants = permissions.forSite(origin);
            String[] options = new String[2 + grants.size()];
            options[0] = "افزودن پوشهٔ فقط خواندنی";
            options[1] = "افزودن پوشهٔ قابل خواندن و ویرایش";
            for (int i = 0; i < grants.size(); i++) options[i + 2] = grants.get(i).base;
            new AlertDialog.Builder(this).setTitle("پوشه‌های مجاز همین سایت").setItems(options, (dialog,index) -> {
                if (index < 2) {
                    pickingFor = origin;
                    Intent pickTree = new Intent(Intent.ACTION_OPEN_DOCUMENT_TREE);
                    pickTree.addFlags(READ | (index == 1 ? WRITE : 0) | Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION | Intent.FLAG_GRANT_PREFIX_URI_PERMISSION);
                    startActivityForResult(pickTree,index == 1 ? GRANT_WRITE : GRANT_READ);
                } else {
                    PathDocuments.Grant grant = grants.get(index-2);
                    String access = grant.writable ? "خواندن و ویرایش" : "فقط خواندن";
                    new AlertDialog.Builder(this).setTitle(access).setMessage(grant.base)
                        .setNeutralButton("کپی مسیر", (d, b) -> {
                            android.content.ClipboardManager clipboard = getSystemService(android.content.ClipboardManager.class);
                            if (clipboard != null) {
                                clipboard.setPrimaryClip(android.content.ClipData.newPlainText("مسیر پوشه", grant.base));
                                status.setText("مسیر کپی شد. در چت نام فایل را به آخر آن اضافه کن.");
                            }
                        })
                        .setPositiveButton("برداشتن مجوز",(d,b) -> {
                            try {
                                permissions.change(origin,grant.tree,null);
                                releaseUnused(grant.tree);
                                updateGrants();
                            } catch (Exception error) { status.setText("برداشتن مجوز کامل نشد."); }
                        }).setNegativeButton("لغو",null).show();
                }
            }).setNegativeButton("بستن",null).show();
        } catch (Exception error) { status.setText("اول نشانی معتبر سایت خصوصی را وارد کن."); }
    }

    private void releaseUnused(Uri uri) {
        if (uri.equals(folder)) return;
        int needed = permissions.requiredFlags(uri);
        for (UriPermission permission : getContentResolver().getPersistedUriPermissions()) {
            if (!uri.equals(permission.getUri())) continue;
            int flags = (permission.isReadPermission() ? READ : 0) | (permission.isWritePermission() ? WRITE : 0);
            int unused = flags & ~needed;
            if (unused != 0) getContentResolver().releasePersistableUriPermission(uri, unused);
        }
    }

    @Override protected void onSaveInstanceState(Bundle state) {
        super.onSaveInstanceState(state);
        state.putString("pickingFor", pickingFor);
    }

    @Override
    protected void onActivityResult(int code, int result, Intent data) {
        super.onActivityResult(code, result, data);
        if (code != PICK_FOLDER && code != GRANT_READ && code != GRANT_WRITE) return;
        if (result != RESULT_OK || data == null) {
            pickingFor = null;
            return;
        }
        Uri chosen = data.getData();
        if (!PhoneFiles.allowedTree(chosen)) {
            status.setText("یک زیرپوشهٔ حافظهٔ داخلی یا کارت حافظه را انتخاب کن.");
            return;
        }
        try {
            int flags = data.getFlags() & (code == GRANT_READ ? READ : READ | WRITE);
            if ((flags & READ) == 0) throw new SecurityException();
            if (code == GRANT_WRITE && (flags & WRITE) == 0) throw new SecurityException();
            getContentResolver().takePersistableUriPermission(chosen, flags);
            if (code != PICK_FOLDER) {
                String origin = BridgeService.origin(site.getText().toString()).toString();
                if (!origin.equals(pickingFor)) { releaseUnused(chosen); throw new SecurityException(); }
                permissions.change(origin, chosen, code == GRANT_WRITE);
                releaseUnused(chosen);
                permissions.rememberOrigin(origin);
                pickingFor = null;
                updateGrants();
                return;
            }
            Uri previous = folder;
            folder = chosen;
            permissions.setLegacy(chosen);
            if (previous != null) releaseUnused(previous);
            BridgeService.status = "";
            updateFolderLabel();
        } catch (Exception error) {
            // شاید اندروید مجوز رو داده باشه ولی ذخیرهٔ تنظیمات نیمه‌کاره مونده باشه.
            try { releaseUnused(chosen); } catch (RuntimeException ignored) {}
            pickingFor = null;
            status.setText("مجوز این پوشه کامل ثبت نشد. مسیر و دسترسی نمایش‌داده‌شده را بررسی کن.");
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
        String origin;
        try {
            origin = BridgeService.origin(site.getText().toString()).toString();
        } catch (IllegalArgumentException error) {
            status.setText("نشانی HTTPS سایت خصوصی را بررسی کن.");
            return;
        }
        String bridgeKey = key.getText().toString().trim();
        String hostToken = token.getText().toString().trim();
        try {
            if (folder == null && !attended.isChecked() && permissions.forSite(origin).isEmpty()) {
                status.setText("یک پوشهٔ مجاز اضافه کن یا انتخاب دستی روی گوشی را فعال کن."); return;
            }
            if (remember.isChecked() && memory.exists() && bridgeKey.isEmpty() && hostToken.isEmpty()) {
                JSONObject stored = memory.load(origin);
                bridgeKey = stored.getString("key"); hostToken = stored.getString("token");
            }
        } catch (Exception error) { status.setText("تنظیم این سایت را بررسی کن و کلیدها را دوباره وارد کن."); return; }
        if (!bridgeKey.matches("[a-f0-9]{64}") || !hostToken.matches("[A-Za-z0-9_-]{20,160}")) {
            status.setText("کلید اندروید یا توکن Site معتبر نیست.");
            return;
        }
        if (folder != null && writable.isChecked() && !hasWriteGrant()) {
            status.setText("اندروید برای این پوشه مجوز نوشتن نداده است.");
            return;
        }
        if (Build.VERSION.SDK_INT >= 33 && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(new String[]{Manifest.permission.POST_NOTIFICATIONS}, NOTIFICATIONS);
            return;
        }
        Intent intent = new Intent(this, BridgeService.class)
            .putExtra("site", origin).putExtra("key", bridgeKey).putExtra("token", hostToken)
            .putExtra("folder", folder == null ? null : folder.toString()).putExtra("writable", writable.isChecked())
            .putExtra("attended", attended.isChecked());
        try {
            if (remember.isChecked()) memory.save(origin,bridgeKey,hostToken);
            permissions.rememberOrigin(origin);
            startForegroundService(intent);
            key.setText("");
            token.setText("");
            status.setText("در حال شروع اتصال…");
        } catch (Exception error) {
            status.setText("اندروید اجازهٔ شروع اتصال را نداد.");
        }
    }

    private boolean hasWriteGrant() {
        return getContentResolver().getPersistedUriPermissions().stream()
            .anyMatch(permission -> permission.getUri().equals(folder) && permission.isWritePermission());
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
        manage.setEnabled(!active);
        remember.setEnabled(!active);
        site.setEnabled(!active);
        start.setEnabled(!active);
        stop.setEnabled(active);
        writable.setEnabled(!active);
        attended.setEnabled(!active);
        reviewAction.setVisibility(active && BridgeService.pending != null ? View.VISIBLE : View.GONE);
        String next = BridgeService.status;
        if (!next.equals(shownServiceStatus)) {
            shownServiceStatus = next;
            status.setText(next);
        }
    }

    @Override
    protected void onResume() {
        super.onResume();
        handler.post(refresh);
    }

    @Override
    protected void onPause() {
        handler.removeCallbacks(refresh);
        super.onPause();
    }
}
