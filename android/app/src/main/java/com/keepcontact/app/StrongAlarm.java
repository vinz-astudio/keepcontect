package com.keepcontact.app;

import android.app.AlarmManager;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.media.AudioAttributes;
import android.media.RingtoneManager;
import android.net.Uri;
import android.os.Build;
import android.service.notification.StatusBarNotification;
import android.util.Log;

import androidx.core.app.NotificationCompat;
import androidx.core.app.NotificationManagerCompat;

import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.Locale;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Plan B for the strong "是否平安" buffer on Android (human decisions 2026-12-16).
 *
 * Countdown ("dead-man") design, same as iOS KcStrongAlarm: whenever KC runs (app
 * open, a ping, the periodic worker, an FCM wake) it asks the server when the next
 * "是否平安" buffer would open (public.strong_alarm_ring_at, migration
 * 20261216130000) and moves one alarm-clock alarm there. If the device goes quiet,
 * the alarm already scheduled still rings.
 *
 * Ringing is a notification on its own alarm channel: alarm audio usage (plays in
 * Silent mode and through the default "alarms allowed" Do Not Disturb setting),
 * insistent sound, a full-screen intent when Android grants it, and a
 * "停止响铃" action. Stopping it only stops the sound: it is NOT 一切平安. The
 * person answers on the 「是否平安」 page in KC with a long press; that page calls
 * answer(), which also stops the sound.
 *
 * Native code holds only a read-only capability: it reads the ring time, nothing else.
 */
final class StrongAlarm {
    private static final String TAG = "KcStrongAlarm";
    private static final String PREFS = "kc_strong_alarm";
    private static final String KEY_SECRET = "secret";
    private static final String KEY_URL = "supabaseUrl";
    private static final String KEY_ANON = "anonKey";
    private static final String KEY_RING_AT = "ringAt";
    private static final String KEY_FIRED_AT = "firedAt";
    private static final String KEY_ANSWERED_AT = "answeredAt";
    private static final String KEY_TEST_UNTIL = "testUntil";
    private static final String KEY_LAST_SYNC = "lastSync";
    private static final String KEY_LAST_REFRESH = "lastRefresh";

    static final String CHANNEL_ID = "kc_strong_alarm_v1";
    static final String ACTION_FIRE = "com.keepcontact.app.STRONG_ALARM_FIRE";
    static final String ACTION_STOP = "com.keepcontact.app.STRONG_ALARM_STOP";
    static final String EXTRA_STRONG_ALARM = "kcStrongAlarm";
    private static final String NOTIFICATION_TAG = "kc_strong_alarm";
    private static final int NOTIFICATION_ID = 7461;
    /** After this long an unanswered ring no longer opens the page by itself. */
    private static final long ASK_WINDOW_MS = 12L * 3600_000L;
    /** The sound stops by itself after this long, like a clock alarm. */
    private static final long RING_TIMEOUT_MS = 10L * 60_000L;

    private static final ExecutorService EXECUTOR = Executors.newSingleThreadExecutor();

    private StrongAlarm() {}

    private static SharedPreferences prefs(Context context) {
        return context.getApplicationContext().getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    // --- Capability ---------------------------------------------------------

    static void configure(Context context, String secret, String supabaseUrl, String anonKey) {
        prefs(context).edit()
            .putString(KEY_SECRET, secret)
            .putString(KEY_URL, supabaseUrl)
            .putString(KEY_ANON, anonKey)
            .apply();
    }

    /** Sign-out: no alarm and no capability remain on the device. */
    static synchronized void clear(Context context) {
        cancelScheduled(context);
        stopRinging(context);
        prefs(context).edit().clear().apply();
    }

    static boolean isConfigured(Context context) {
        SharedPreferences p = prefs(context);
        return p.getString(KEY_SECRET, null) != null && p.getString(KEY_URL, null) != null
            && p.getString(KEY_ANON, null) != null;
    }

    // --- Countdown ----------------------------------------------------------

    /** After evidence reached the server: refresh on a background thread, at most once a minute. */
    static void refreshAfterEvidence(Context context) {
        Context app = context.getApplicationContext();
        if (!isConfigured(app)) return;
        long now = System.currentTimeMillis();
        SharedPreferences p = prefs(app);
        if (now - p.getLong(KEY_LAST_REFRESH, 0) < 60_000L) return;
        p.edit().putLong(KEY_LAST_REFRESH, now).apply();
        EXECUTOR.execute(() -> refresh(app));
    }

    /**
     * Asks the server for the ring time and moves the alarm. Blocking: call it off
     * the main thread. On any failure the alarm already scheduled stays: that is
     * the dead-man part.
     */
    static void refresh(Context context) {
        Context app = context.getApplicationContext();
        SharedPreferences p = prefs(app);
        String secret = p.getString(KEY_SECRET, null);
        String base = p.getString(KEY_URL, null);
        String anon = p.getString(KEY_ANON, null);
        if (secret == null || base == null || anon == null) return;
        String stamp = new java.text.SimpleDateFormat("yyyy-MM-dd HH:mm:ss", Locale.US)
            .format(new java.util.Date());
        HttpURLConnection conn = null;
        try {
            conn = (HttpURLConnection) new URL(base + "/rest/v1/rpc/strong_alarm_ring_at").openConnection();
            conn.setConnectTimeout(10_000);
            conn.setReadTimeout(10_000);
            conn.setRequestMethod("POST");
            conn.setRequestProperty("Content-Type", "application/json");
            conn.setRequestProperty("apikey", anon);
            conn.setRequestProperty("Authorization", "Bearer " + anon);
            conn.setDoOutput(true);
            byte[] body = new JSONObject().put("_secret", secret).toString().getBytes(StandardCharsets.UTF_8);
            try (OutputStream os = conn.getOutputStream()) { os.write(body); }
            int code = conn.getResponseCode();
            String text = read(code >= 400 ? conn.getErrorStream() : conn.getInputStream());
            p.edit().putLong(KEY_LAST_REFRESH, System.currentTimeMillis()).apply();
            if (code != 200) {
                p.edit().putString(KEY_LAST_SYNC, stamp + " HTTP " + code).apply();
                return;
            }
            JSONObject json = new JSONObject(text);
            if (!json.optBoolean("ok", false)) {
                String reason = json.optString("reason", "?");
                p.edit().putString(KEY_LAST_SYNC, stamp + " " + reason).apply();
                if ("revoked".equals(reason) || "unknown".equals(reason)) clear(app);
                return;
            }
            Long ringAt = null;
            if (json.has("ring_at_ms") && !json.isNull("ring_at_ms")) ringAt = json.getLong("ring_at_ms");
            String result = apply(app, ringAt);
            p.edit().putString(KEY_LAST_SYNC, stamp + " " + result).apply();
        } catch (Exception e) {
            Log.d(TAG, "refresh failed", e);
            p.edit().putString(KEY_LAST_SYNC, stamp + " 网络失败：" + e.getClass().getSimpleName()).apply();
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    private static String read(InputStream stream) throws java.io.IOException {
        if (stream == null) return "";
        StringBuilder out = new StringBuilder();
        try (BufferedReader reader = new BufferedReader(new InputStreamReader(stream, StandardCharsets.UTF_8))) {
            String line;
            while ((line = reader.readLine()) != null) out.append(line);
        }
        return out.toString();
    }

    /** Moves the one alarm to ringAt (epoch ms, or null for none). Returns a short diagnostic. */
    static synchronized String apply(Context context, Long ringAt) {
        long now = System.currentTimeMillis();
        SharedPreferences p = prefs(context);
        rollFired(context, now);
        if (p.getLong(KEY_TEST_UNTIL, 0) > now) return "test alarm kept";
        if (isRinging(context)) return "ringing; kept";
        if (ringAt == null) {
            cancelScheduled(context);
            return "no buffer; cancelled";
        }
        long target = ringAt;
        long scheduled = p.getLong(KEY_RING_AT, 0);
        if (target <= now) {
            // The buffer is already due (an open alert). Ring once for it, now,
            // unless this ring time already rang or was answered.
            long handled = Math.max(p.getLong(KEY_FIRED_AT, 0), p.getLong(KEY_ANSWERED_AT, 0));
            if (target <= handled + 1000) return "due; already rang";
            target = now + 5_000L;
        }
        if (scheduled > now && Math.abs(scheduled - target) < 30_000L) return "unchanged";
        return schedule(context, target);
    }

    /** Device test: one ring in `seconds`, kept until it has rung. */
    static synchronized String test(Context context, double seconds) {
        long now = System.currentTimeMillis();
        rollFired(context, now);
        long at = now + (long) (Math.max(30, Math.min(seconds, 3600)) * 1000);
        String result = schedule(context, at);
        prefs(context).edit().putLong(KEY_TEST_UNTIL, at + 60_000L).apply();
        return result;
    }

    /** Boot or app update cleared the system alarm: set it again from the stored time. */
    static synchronized void rearm(Context context) {
        long ringAt = prefs(context).getLong(KEY_RING_AT, 0);
        if (ringAt > System.currentTimeMillis()) schedule(context, ringAt);
        refreshAfterEvidence(context);
    }

    static boolean canScheduleExact(Context context) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) return true;
        AlarmManager manager = context.getSystemService(AlarmManager.class);
        return manager != null && manager.canScheduleExactAlarms();
    }

    static boolean canUseFullScreenIntent(Context context) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.UPSIDE_DOWN_CAKE) return true;
        NotificationManager manager = context.getSystemService(NotificationManager.class);
        return manager != null && manager.canUseFullScreenIntent();
    }

    private static PendingIntent firePending(Context context) {
        Intent fire = new Intent(context, StrongAlarmReceiver.class).setAction(ACTION_FIRE);
        return PendingIntent.getBroadcast(context, 1, fire,
            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
    }

    private static PendingIntent openPending(Context context, int requestCode) {
        Intent launch = context.getPackageManager().getLaunchIntentForPackage(context.getPackageName());
        if (launch == null) launch = new Intent(context, MainActivity.class);
        launch.setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        launch.putExtra(EXTRA_STRONG_ALARM, true);
        return PendingIntent.getActivity(context, requestCode, launch,
            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
    }

    private static String schedule(Context context, long at) {
        AlarmManager manager = context.getSystemService(AlarmManager.class);
        if (manager == null) return "no alarm manager";
        PendingIntent fire = firePending(context);
        manager.cancel(fire);
        String mode;
        try {
            if (canScheduleExact(context)) {
                // An alarm clock is exact, survives Doze and shows the clock icon.
                manager.setAlarmClock(new AlarmManager.AlarmClockInfo(at, openPending(context, 2)), fire);
                mode = "scheduled (exact)";
            } else {
                // Without the exact-alarm grant Android may deliver this minutes late.
                manager.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, at, fire);
                mode = "scheduled (inexact)";
            }
        } catch (SecurityException e) {
            manager.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, at, fire);
            mode = "scheduled (inexact)";
        }
        prefs(context).edit().putLong(KEY_RING_AT, at).apply();
        return mode;
    }

    private static void cancelScheduled(Context context) {
        AlarmManager manager = context.getSystemService(AlarmManager.class);
        if (manager != null) manager.cancel(firePending(context));
        SharedPreferences p = prefs(context);
        if (p.getLong(KEY_RING_AT, 0) > System.currentTimeMillis()) p.edit().remove(KEY_RING_AT).apply();
    }

    /** A scheduled time that has passed becomes "fired": it rang, or should have. */
    private static void rollFired(Context context, long now) {
        SharedPreferences p = prefs(context);
        long ringAt = p.getLong(KEY_RING_AT, 0);
        if (ringAt <= 0 || ringAt > now) return;
        p.edit().putLong(KEY_FIRED_AT, Math.max(ringAt, p.getLong(KEY_FIRED_AT, 0)))
            .remove(KEY_RING_AT).apply();
    }

    // --- Ringing ------------------------------------------------------------

    /** The alarm time arrived (StrongAlarmReceiver). */
    static void onFire(Context context) {
        synchronized (StrongAlarm.class) {
            long now = System.currentTimeMillis();
            SharedPreferences p = prefs(context);
            long ringAt = p.getLong(KEY_RING_AT, 0);
            long stamp = ringAt > 0 && ringAt <= now + 60_000L ? Math.min(ringAt, now) : now;
            p.edit().putLong(KEY_FIRED_AT, Math.max(stamp, p.getLong(KEY_FIRED_AT, 0)))
                .remove(KEY_RING_AT).remove(KEY_TEST_UNTIL).apply();
        }
        ensureChannel(context);
        boolean zh = Locale.getDefault().getLanguage().startsWith("zh");
        String title = zh ? "KC：你平安吗？" : "KC: are you safe?";
        String body = zh ? "打开 KC，长按「一切安好」报平安。停止响铃不算报平安。"
            : "Open KC and hold “I am safe”. Stopping the sound does not check you in.";
        PendingIntent open = openPending(context, 3);
        Intent stop = new Intent(context, StrongAlarmReceiver.class).setAction(ACTION_STOP);
        PendingIntent stopPending = PendingIntent.getBroadcast(context, 4, stop,
            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        NotificationCompat.Builder builder = new NotificationCompat.Builder(context, CHANNEL_ID)
            .setSmallIcon(context.getApplicationInfo().icon)
            .setContentTitle(title)
            .setContentText(body)
            .setStyle(new NotificationCompat.BigTextStyle().bigText(body))
            .setPriority(NotificationCompat.PRIORITY_MAX)
            .setCategory(NotificationCompat.CATEGORY_ALARM)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .setOngoing(true)
            .setAutoCancel(false)
            .setTimeoutAfter(RING_TIMEOUT_MS)
            .setContentIntent(open)
            .addAction(0, zh ? "停止响铃" : "Stop sound", stopPending);
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) {
            builder.setSound(alarmSound(), android.media.AudioManager.STREAM_ALARM);
        }
        if (canUseFullScreenIntent(context)) builder.setFullScreenIntent(open, true);
        Notification notification = builder.build();
        notification.flags |= Notification.FLAG_INSISTENT;
        try {
            NotificationManagerCompat.from(context).notify(NOTIFICATION_TAG, NOTIFICATION_ID, notification);
        } catch (SecurityException e) {
            Log.w(TAG, "notifications not allowed", e);
        }
        // The next buffer, in case the person stays away.
        refreshAfterEvidence(context);
    }

    /** "停止响铃" or the long press: the sound stops. Only the long press is 一切平安. */
    static void stopRinging(Context context) {
        NotificationManagerCompat.from(context).cancel(NOTIFICATION_TAG, NOTIFICATION_ID);
    }

    static boolean isRinging(Context context) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.M) return false;
        NotificationManager manager = context.getSystemService(NotificationManager.class);
        if (manager == null) return false;
        try {
            for (StatusBarNotification active : manager.getActiveNotifications()) {
                if (active.getId() == NOTIFICATION_ID && NOTIFICATION_TAG.equals(active.getTag())) return true;
            }
        } catch (RuntimeException ignored) {
            // Some ROMs throw here; treat as not ringing.
        }
        return false;
    }

    /** The 「是否平安」 page after the long press recorded 一切平安. */
    static synchronized void answer(Context context) {
        long now = System.currentTimeMillis();
        stopRinging(context);
        rollFired(context, now);
        prefs(context).edit().putLong(KEY_ANSWERED_AT, now).remove(KEY_TEST_UNTIL).apply();
    }

    private static Uri alarmSound() {
        Uri uri = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_ALARM);
        return uri != null ? uri : RingtoneManager.getDefaultUri(RingtoneManager.TYPE_RINGTONE);
    }

    static void ensureChannel(Context context) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;
        NotificationManager manager = context.getSystemService(NotificationManager.class);
        if (manager == null) return;
        boolean zh = Locale.getDefault().getLanguage().startsWith("zh");
        NotificationChannel channel = new NotificationChannel(
            CHANNEL_ID, zh ? "「是否平安」闹钟" : "“Are you safe?” alarm", NotificationManager.IMPORTANCE_HIGH);
        channel.setDescription(zh ? "KC 要确认你平安时响铃，静音时也响" : "Rings when KC needs to know you are safe, also in Silent mode");
        // Alarm usage: Android plays it on the alarm stream, which Silent mode does
        // not mute and Do Not Disturb lets through while "alarms" are allowed.
        channel.setSound(alarmSound(), new AudioAttributes.Builder()
            .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
            .setUsage(AudioAttributes.USAGE_ALARM)
            .build());
        channel.enableVibration(true);
        channel.setVibrationPattern(new long[] {0, 800, 400, 800, 400, 800});
        channel.setLockscreenVisibility(Notification.VISIBILITY_PUBLIC);
        // Only honoured with Do Not Disturb access; harmless without it.
        channel.setBypassDnd(true);
        manager.createNotificationChannel(channel);
    }

    // --- Status for the web layer -----------------------------------------------

    static JSONObject status(Context context) {
        long now = System.currentTimeMillis();
        synchronized (StrongAlarm.class) { rollFired(context, now); }
        SharedPreferences p = prefs(context);
        boolean ringing = isRinging(context);
        long fired = p.getLong(KEY_FIRED_AT, 0);
        long answered = p.getLong(KEY_ANSWERED_AT, 0);
        boolean unanswered = fired > answered && now - fired < ASK_WINDOW_MS;
        JSONObject out = new JSONObject();
        try {
            boolean exact = canScheduleExact(context);
            out.put("supported", true);
            out.put("authorization", exact ? "authorized" : "inexact");
            out.put("exactAlarm", exact);
            out.put("fullScreen", canUseFullScreenIntent(context));
            out.put("notificationsEnabled", NotificationManagerCompat.from(context).areNotificationsEnabled());
            out.put("configured", isConfigured(context));
            out.put("ringing", ringing);
            out.put("askPending", ringing || unanswered);
            out.put("systemVersion", "Android " + Build.VERSION.RELEASE);
            long ringAt = p.getLong(KEY_RING_AT, 0);
            if (ringAt > 0) out.put("ringAt", ringAt);
            if (fired > 0) out.put("lastRingAt", fired);
            String sync = p.getString(KEY_LAST_SYNC, null);
            if (sync != null) out.put("lastSync", sync);
        } catch (org.json.JSONException ignored) {
            // Keys are constants; put() only throws for non-finite numbers.
        }
        return out;
    }
}
