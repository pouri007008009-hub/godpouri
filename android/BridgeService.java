package io.godpouri.companion;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Intent;
import android.net.Uri;
import android.os.IBinder;
import android.os.SystemClock;
import android.util.Base64;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.UUID;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import javax.net.ssl.HttpsURLConnection;
import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;
import org.json.JSONArray;
import org.json.JSONObject;

public final class BridgeService extends Service {
    private static final String CHANNEL = "godpouri-bridge";
    private static final long SESSION_DURATION_MS = 30 * 60_000L;
    private static final int MAX_BATCH_SIZE = 13;
    private static final int MAX_RESPONSE_BYTES = 256 * 1024;
    static final String STOP = "io.godpouri.companion.STOP";
    static volatile String status = "";
    static volatile boolean running;
    static volatile Pending pending;
    private ExecutorService worker;
    private volatile boolean stopping;
    private final String sessionId = UUID.randomUUID().toString();
    private static synchronized boolean offer(Pending next) {
        if (pending != null && pending.live()) return false;
        pending = next;
        return true;
    }

    private static synchronized void dismiss(Pending expected) {
        if (pending == expected) pending = null;
    }

    static final class Pending {
        final JSONObject job;
        final String id;
        final long until;
        final CompletableFuture<JSONObject> result = new CompletableFuture<>();
        private boolean acting;

        Pending(JSONObject job) throws Exception {
            this.job = job;
            this.id = job.getString("id");
            this.until = job.getLong("until");
        }

        boolean live() {
            return pending == this && !result.isDone() && until > System.currentTimeMillis();
        }

        synchronized boolean begin() {
            if (acting || !live()) return false;
            acting = true;
            return true;
        }
        synchronized boolean inProgress() { return acting; }
    }

    static URI origin(String value) {
        URI uri = URI.create(value.trim());
        String host = uri.getHost();
        String path = uri.getRawPath();
        boolean isSiteHost = host != null && host.toLowerCase(java.util.Locale.ROOT).matches("[a-z0-9][a-z0-9.-]*\\.chatgpt\\.site");
        if (!"https".equals(uri.getScheme()) || !isSiteHost ||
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
            boolean writable = intent.getBooleanExtra("writable", false);
            boolean attended = intent.getBooleanExtra("attended", false);
            String tree = intent.getStringExtra("folder");
            PhoneFiles files = tree == null ? null : new PhoneFiles(getContentResolver(), Uri.parse(tree), writable);
            startForeground(1, notification());
            running = true;
            status = "در حال اتصال…";
            worker = Executors.newFixedThreadPool(2);
            worker.execute(() -> {
                try {
                    checkPairedSite(site, key, token);
                    if (stopping) return;
                    worker.execute(() -> attendedRelay(site, key, token, attended, writable));
                    relay(site, key, token, files);
                } catch (Exception error) {
                    status = "اتصال تأیید نشد. نشانی سایت، نسخهٔ افزونه و کلید گوشی را بررسی کن.";
                    stopSelf();
                }
            });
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
            .setContentText(pending == null ? "اتصال گوشی فعال است" : "برای بررسی درخواست چت اینجا بزن").setContentIntent(open).setOngoing(true)
            .addAction(new Notification.Action.Builder(null, "قطع اتصال", stop).build()).build();
    }

    private void relay(URI site, String key, String token, PhoneFiles files) {
        // مدت نشست رو با زمان سپری‌شده حساب کن که عوض شدن ساعت گوشی جابه‌جاش نکنه.
        long stopAt = SystemClock.elapsedRealtime() + SESSION_DURATION_MS;
        try {
            while (!Thread.currentThread().isInterrupted() && SystemClock.elapsedRealtime() < stopAt) {
                try {
                    JSONArray jobs = request(site, key, token, null).getJSONArray("jobs");
                    status = "متصل است. نشست پس از ۳۰ دقیقه قطع می‌شود.";
                    int batchSize = Math.min(jobs.length(), MAX_BATCH_SIZE);
                    for (int i = 0; i < batchSize; i++) {
                        if (stopping || Thread.currentThread().isInterrupted() || SystemClock.elapsedRealtime() >= stopAt) return;
                        JSONObject job = jobs.getJSONObject(i);
                        if (job.optLong("until") <= System.currentTimeMillis()) continue;
                        String id = job.getString("id");
                        String kind = job.getString("kind");
                        if (!id.matches("[a-f0-9-]{36}")) continue;
                        JSONObject result;
                        try {
                            if (files == null) throw new IOException("پوشه‌ای برای این ابزار انتخاب نشده است.");
                            if (kind.equals("apply") && !confirmChange(job, stopAt)) {
                                result = new JSONObject().put("error", "عملیات روی گوشی تأیید نشد.").put("uncertain", false);
                            } else {
                                result = files.handle(job);
                            }
                        } catch (PhoneFiles.FileProblem e) {
                            result = new JSONObject().put("error", e.getMessage());
                        } catch (Exception e) {
                            result = new JSONObject().put("error", "گوشی نتوانست دسترسی یا نتیجهٔ فایل را تأیید کند.");
                        }
                        if (kind.equals("apply") && result.has("error") && !result.has("uncertain")) result.put("uncertain", true);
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

    private boolean confirmChange(JSONObject job, long stopAt) throws Exception {
        long remaining = Math.min(stopAt - SystemClock.elapsedRealtime(), job.getLong("until") - System.currentTimeMillis());
        if (remaining <= 0) return false;
        JSONObject description = new JSONObject(job.toString()).put("category", "approval").put("operation", job.getString("action"));
        Pending review = new Pending(description);
        if (!offer(review)) return false;
        try {
            getSystemService(NotificationManager.class).notify(1, notification());
            return review.result.get(remaining, TimeUnit.MILLISECONDS).optString("status").equals("confirmed");
        } finally {
            dismiss(review);
            if (!stopping) getSystemService(NotificationManager.class).notify(1, notification());
        }
    }

    private void attendedRelay(URI site, String key, String token, boolean enabled, boolean writable) {
        JSONObject receipt = null;
        long stopAt = SystemClock.elapsedRealtime() + SESSION_DURATION_MS;
        FolderPermissions grants = new FolderPermissions(this);
        try (PathDocuments paths = new PathDocuments(getContentResolver(), () -> grants.forSite(site.toString()),
            () -> !stopping && SystemClock.elapsedRealtime() < stopAt, new java.io.File(getCacheDir(), "path-transfers"))) {
            while (!stopping && !Thread.currentThread().isInterrupted() && SystemClock.elapsedRealtime() < stopAt) {
                try {
                    paths.expire();
                    if (receipt == null) {
                        JSONObject response = request(site, key, token, null, "/device-bridge/android");
                        JSONObject job = response.optJSONObject("job");
                        if (job != null) {
                            Pending offer = new Pending(job);
                            String action = job.optString("operation");
                            boolean changesFile = job.optString("category").equals("file") && !action.equals("read") && !action.equals("list");
                            JSONObject result = new JSONObject().put("status", "cancelled");
                            long timeLeft = Math.min(stopAt - SystemClock.elapsedRealtime(), offer.until - System.currentTimeMillis());
                            if ("path".equals(job.optString("category"))) {
                                result = paths.run(job);
                            } else if (enabled && (!changesFile || writable) && timeLeft > 0 && offer(offer)) {
                                getSystemService(NotificationManager.class).notify(1, notification());
                                try { result = offer.result.get(timeLeft, TimeUnit.MILLISECONDS); }
                                catch (TimeoutException error) { result = new JSONObject().put("status", "unknown"); }
                                finally { dismiss(offer); }
                                getSystemService(NotificationManager.class).notify(1, notification());
                            }
                            receipt = result.put("id", offer.id);
                        }
                    }
                    if (receipt != null) {
                        request(site, key, token, receipt, "/device-bridge/android");
                        receipt = null;
                    }
                } catch (Rejected error) {
                    return;
                } catch (InterruptedException error) {
                    throw error;
                } catch (Exception error) {
                    // رسید قبلی رو نگه دار که قطع اینترنت، کار روی فایل رو تکرار نکنه.
                }
                Thread.sleep(2000);
            }
        } catch (InterruptedException error) {
            Thread.currentThread().interrupt();
        } catch (IOException error) {
            status = "فضای موقت گوشی برای کار با فایل در دسترس نیست.";
        }
    }

    private void sendReceipt(URI site, String key, String token, JSONObject result) throws Exception {
        // این بار فقط رسید رو بفرست. کار روی فایل قبل از ورود به این متد تموم شده.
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

    private void checkPairedSite(URI site, String key, String token) throws Exception {
        String challenge = UUID.randomUUID().toString();
        JSONObject response = request(site, null, token, null, "/bridge-handshake/android?challenge=" + challenge);
        Mac mac = Mac.getInstance("HmacSHA256");
        mac.init(new SecretKeySpec(key.getBytes(StandardCharsets.UTF_8), "HmacSHA256"));
        byte[] expected = mac.doFinal(("godpouri-pair\nandroid\n" + site + "\n" + challenge).getBytes(StandardCharsets.UTF_8));
        byte[] responseProof = Base64.decode(response.getString("proof"), Base64.URL_SAFE | Base64.NO_WRAP | Base64.NO_PADDING);
        if (!MessageDigest.isEqual(expected, responseProof)) throw new Rejected();
    }

    private JSONObject request(URI site, String key, String token, JSONObject receipt) throws Exception {
        return request(site, key, token, receipt, "/android-bridge");
    }

    private JSONObject request(URI site, String key, String token, JSONObject receipt, String route) throws Exception {
        HttpsURLConnection http = (HttpsURLConnection) site.resolve(route).toURL().openConnection();
        try {
            http.setInstanceFollowRedirects(false);
            http.setConnectTimeout(7000);
            http.setReadTimeout(7000);
            http.setRequestProperty("Accept", "application/json");
            if (key != null) {
                http.setRequestProperty("x-godpouri-android", key);
                http.setRequestProperty("x-godpouri-session", sessionId);
                http.setRequestProperty("x-godpouri-path-version", "2");
            }
            http.setRequestProperty("OAI-Sites-Authorization", "Bearer " + token);
            if (receipt != null) {
                http.setRequestMethod("POST");
                http.setDoOutput(true);
                http.setRequestProperty("Content-Type", "application/json");
                byte[] payload = receipt.toString().getBytes(StandardCharsets.UTF_8);
                http.setFixedLengthStreamingMode(payload.length);
                try (OutputStream output = http.getOutputStream()) {
                    output.write(payload);
                }
            }
            int code = http.getResponseCode();
            if (code == 401 || code == 403 || (code >= 300 && code < 400)) throw new Rejected();
            if ((code == 409 || code == 400) && receipt != null) return new JSONObject();
            if (code != 200) throw new IOException("Unexpected bridge response");
            try (InputStream input = http.getInputStream(); ByteArrayOutputStream body = new ByteArrayOutputStream()) {
                byte[] chunk = new byte[1024];
                int count;
                while ((count = input.read(chunk)) != -1) {
                    if (body.size() + count > MAX_RESPONSE_BYTES) throw new IOException("Bridge response exceeded limit");
                    body.write(chunk, 0, count);
                }
                return new JSONObject(new String(body.toByteArray(), StandardCharsets.UTF_8));
            }
        } finally {
            http.disconnect();
        }
    }

    @Override
    public void onTimeout(int startId, int foregroundServiceType) {
        stopSelf();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    @Override
    public void onDestroy() {
        stopping = true;
        pending = null;
        if (worker != null) worker.shutdownNow();
        running = false;
        stopForeground(STOP_FOREGROUND_REMOVE);
        super.onDestroy();
    }

    private static final class Rejected extends IOException {}
}
