// گادپوری — اتصال گوشی با اعلان روشن است و با توقف قطع می‌شود.
package io.godpouri.companion;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Intent;
import android.net.Uri;
import android.os.IBinder;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import javax.net.ssl.HttpsURLConnection;
import org.json.JSONArray;
import org.json.JSONObject;

public final class BridgeService extends Service {
    private static final String CHANNEL = "godpouri-bridge";
    static final String STOP = "io.godpouri.companion.STOP";
    static volatile String status = "";
    static volatile boolean running;
    private ExecutorService worker;

    static URI origin(String value) {
        URI uri = URI.create(value.trim());
        String host = uri.getHost();
        String path = uri.getRawPath();
        if (!"https".equals(uri.getScheme()) || host == null || !host.toLowerCase(java.util.Locale.ROOT).matches("[a-z0-9][a-z0-9.-]*\\.chatgpt\\.site") ||
            uri.getRawUserInfo() != null || (uri.getPort() != -1 && uri.getPort() != 443) ||
            !(path.equals("/") || path.isEmpty()) || uri.getRawQuery() != null || uri.getRawFragment() != null) {
            throw new IllegalArgumentException("نشانی خصوصی ChatGPT Site معتبر نیست.");
        }
        return URI.create("https://" + host.toLowerCase(java.util.Locale.ROOT));
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent == null || STOP.equals(intent.getAction())) {
            stopSelf();
            return START_NOT_STICKY;
        }
        if (worker != null) return START_NOT_STICKY;
        try {
            URI site = origin(intent.getStringExtra("site"));
            String key = intent.getStringExtra("key");
            String token = intent.getStringExtra("token");
            if (key == null || !key.matches("[a-f0-9]{64}") || token == null || !token.matches("[A-Za-z0-9_-]{20,160}")) {
                throw new IllegalArgumentException("کلید اتصال معتبر نیست.");
            }
            PhoneFiles files = new PhoneFiles(getContentResolver(), Uri.parse(intent.getStringExtra("folder")),
                intent.getBooleanExtra("writable", false));
            startForeground(1, notification());
            running = true;
            status = "در حال اتصال…";
            worker = Executors.newSingleThreadExecutor();
            worker.execute(() -> relay(site, key, token, files));
        } catch (RuntimeException error) {
            status = "پل شروع نشد. نشانی، کلیدها و مجوز پوشه را بررسی کن.";
            stopSelf();
        }
        return START_NOT_STICKY;
    }

    private Notification notification() {
        NotificationManager manager = getSystemService(NotificationManager.class);
        manager.createNotificationChannel(new NotificationChannel(CHANNEL, "اتصال godpouri", NotificationManager.IMPORTANCE_LOW));
        PendingIntent open = PendingIntent.getActivity(this, 1, new Intent(this, MainActivity.class), PendingIntent.FLAG_IMMUTABLE);
        PendingIntent stop = PendingIntent.getService(this, 2, new Intent(this, BridgeService.class).setAction(STOP), PendingIntent.FLAG_IMMUTABLE);
        return new Notification.Builder(this, CHANNEL)
            .setSmallIcon(android.R.drawable.stat_notify_sync).setContentTitle("godpouri فعال است")
            .setContentText("ارتباط با پوشه‌ای که انتخاب کردی").setContentIntent(open).setOngoing(true)
            .addAction(new Notification.Action.Builder(null, "قطع اتصال", stop).build()).build();
    }

    private void relay(URI site, String key, String token, PhoneFiles files) {
        // یادداشت گادپوری: نشست گوشی کوتاه است و با راه‌اندازی مجدد خودکار شروع نمی‌شود.
        long stopAt = android.os.SystemClock.elapsedRealtime() + 30 * 60_000;
        try {
            while (!Thread.currentThread().isInterrupted() && android.os.SystemClock.elapsedRealtime() < stopAt) {
                try {
                    JSONArray jobs = request(site, key, token, null).getJSONArray("jobs");
                    status = "متصل است. نشست پس از ۳۰ دقیقه قطع می‌شود.";
                    for (int i = 0; i < jobs.length() && i < 13; i++) {
                        if (Thread.currentThread().isInterrupted()) return;
                        JSONObject job = jobs.getJSONObject(i);
                        if (job.optLong("until") <= System.currentTimeMillis()) continue;
                        String id = job.getString("id");
                        String kind = job.getString("kind");
                        if (!id.matches("[a-f0-9-]{36}")) continue;
                        JSONObject result;
                        try {
                            result = files.handle(job);
                        } catch (IOException e) {
                            result = new JSONObject().put("error", e.getMessage());
                        } catch (Exception e) {
                            // خطای ارائه‌دهنده ممکن است مسیر یا شناسهٔ خصوصی داشته باشد.
                            result = new JSONObject().put("error", "گوشی نتوانست دسترسی یا نتیجهٔ فایل را تأیید کند.");
                        }
                        result.put("id", id).put("kind", kind);
                        sendReceipt(site, key, token, result);
                    }
                    Thread.sleep(2000);
                } catch (Rejected e) {
                    status = "سایت اتصال گوشی را نپذیرفت. کلیدها و نشانی را بررسی کن.";
                    return;
                } catch (InterruptedException e) {
                    Thread.currentThread().interrupt();
                } catch (Exception e) {
                    status = "ارتباط قطع شد. دوباره تلاش می‌کنیم.";
                    Thread.sleep(3500);
                }
            }
            status = "نشست گوشی تمام شد.";
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
        } finally {
            stopSelf();
        }
    }

    private static void sendReceipt(URI site, String key, String token, JSONObject result) throws Exception {
        for (int attempt = 0; attempt < 2; attempt++) {
            try {
                request(site, key, token, result);
                return;
            } catch (Rejected e) {
                throw e;
            } catch (IOException e) {
                if (attempt == 1) throw e;
                Thread.sleep(500);
            }
        }
    }

    private static JSONObject request(URI site, String key, String token, JSONObject receipt) throws Exception {
        HttpsURLConnection http = (HttpsURLConnection) site.resolve("/android-bridge").toURL().openConnection();
        try {
            http.setInstanceFollowRedirects(false);
            http.setConnectTimeout(7000);
            http.setReadTimeout(7000);
            http.setRequestProperty("Accept", "application/json");
            http.setRequestProperty("x-godpouri-android", key);
            http.setRequestProperty("OAI-Sites-Authorization", "Bearer " + token);
            if (receipt != null) {
                http.setRequestMethod("POST");
                http.setDoOutput(true);
                http.setRequestProperty("Content-Type", "application/json");
                byte[] payload = receipt.toString().getBytes(StandardCharsets.UTF_8);
                http.setFixedLengthStreamingMode(payload.length);
                try (OutputStream output = http.getOutputStream()) { output.write(payload); }
            }
            int code = http.getResponseCode();
            if (code == 401 || code == 403 || (code >= 300 && code < 400)) throw new Rejected();
            if (code == 409 && receipt != null) return new JSONObject();
            if (code != 200) throw new IOException("Unexpected bridge response");
            try (InputStream input = http.getInputStream(); ByteArrayOutputStream body = new ByteArrayOutputStream()) {
                byte[] chunk = new byte[1024];
                int count;
                while ((count = input.read(chunk)) != -1) {
                    if (body.size() + count > 128_000) throw new IOException("Bridge response exceeded limit");
                    body.write(chunk, 0, count);
                }
                return new JSONObject(new String(body.toByteArray(), StandardCharsets.UTF_8));
            }
        } finally {
            http.disconnect();
        }
    }

    @Override public void onTimeout(int startId, int foregroundServiceType) { stopSelf(); }
    @Override public IBinder onBind(Intent intent) { return null; }

    @Override
    public void onDestroy() {
        if (worker != null) worker.shutdownNow();
        running = false;
        stopForeground(STOP_FOREGROUND_REMOVE);
        super.onDestroy();
    }

    private static final class Rejected extends IOException {}
}
