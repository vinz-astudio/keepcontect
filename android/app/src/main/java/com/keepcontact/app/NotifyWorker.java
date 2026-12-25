package com.keepcontact.app;

import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.os.Build;
import androidx.annotation.NonNull;
import androidx.core.app.NotificationCompat;
import androidx.core.app.NotificationManagerCompat;
import androidx.work.Constraints;
import androidx.work.ExistingPeriodicWorkPolicy;
import androidx.work.NetworkType;
import androidx.work.PeriodicWorkRequest;
import androidx.work.WorkManager;
import androidx.work.Worker;
import androidx.work.WorkerParameters;
import java.io.BufferedReader;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.net.HttpURLConnection;
import java.net.URL;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.util.HashMap;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.TimeUnit;
import org.json.JSONArray;
import org.json.JSONObject;

/**
 * Native notification channel for the Android APK.
 *
 * The Capacitor WebView has no Web Push, so APK users never receive the web
 * notifications that PWA users get. This worker polls the token+HMAC
 * authenticated notify-feed edge function every ~15 minutes and posts local
 * system notifications. Latency (<=15 min) is acceptable for Keep Contact's
 * hour-scale escalation chain; an FCM fast path for GMS devices is a separate
 * proposal (ADR-0004). Content is rendered locally from kind+params — mirrors
 * public/sw.js so both channels speak identical copy.
 */
public class NotifyWorker extends Worker {
    private static final String TAG = "KeepContactPassive";
    private static final String WORK_NAME = "kc-notify-poll";
    // Bumped from "kc_alerts": a channel's importance and sound are frozen at
    // creation, so an install that already has the old channel can never be
    // raised to the settings below. A new id is the only way to reach existing
    // devices — observed 2026-08-01, when a concern landed on the lock screen
    // silently and without waking the screen.
    private static final String CHANNEL_ID = "kc_alerts_v2";

    /** Kinds addressed to the subject themselves — the ones whose whole purpose
     *  is to get a locked phone's owner to unlock and check in before the alert
     *  escalates to other people. Mirrors src/features/push/alertPushKinds.ts. */
    private static final String PREF_LAST_RUN = "notify_worker_last_run";
    /** Scheduled every 15 min; double that is the point where lateness is the device, not jitter. */
    private static final long RUN_OVERDUE_MS = 30 * 60 * 1000L;

    private static boolean isRunOnTime(Context context) {
        SharedPreferences prefs =
            context.getSharedPreferences("keep_contact_passive", Context.MODE_PRIVATE);
        long now = System.currentTimeMillis();
        long previous = prefs.getLong(PREF_LAST_RUN, 0L);
        prefs.edit().putLong(PREF_LAST_RUN, now).apply();
        // A first run has nothing to be late for.
        if (previous <= 0L) return true;
        return (now - previous) <= RUN_OVERDUE_MS;
    }

    /**
     * Whether the platform will honour a full-screen intent from this app.
     *
     * Below Android 14 the manifest declaration is enough. From 14 the grant is
     * separate and revocable by the user, so it has to be asked at the moment of
     * use rather than assumed at build time.
     */
    private static boolean canUseFullScreenIntent(Context context) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.UPSIDE_DOWN_CAKE) return true;
        NotificationManager manager = context.getSystemService(NotificationManager.class);
        return manager != null && manager.canUseFullScreenIntent();
    }

    private static boolean isSelfAddressed(String kind) {
        return "concern".equals(kind) || "self".equals(kind);
    }
    /** Read once by PassivePingPlugin.consumeLaunchNotificationKind. */
    static final String EXTRA_NOTIF_KIND = "kcNotifKind";
    static final String EXTRA_ACK_SAFE = "kcAckSafe";
    private static final String KEY_SINCE = "notify_since";

    public NotifyWorker(@NonNull Context context, @NonNull WorkerParameters params) {
        super(context, params);
    }

    /** Enqueue the periodic poll (idempotent). Initializes the cursor to "now" on
     *  first schedule so old history never floods the user as fresh alerts. */
    static void schedule(Context context) {
        PeriodicWorkRequest request = new PeriodicWorkRequest.Builder(
                NotifyWorker.class, 15, TimeUnit.MINUTES)
            .setConstraints(new Constraints.Builder()
                .setRequiredNetworkType(NetworkType.CONNECTED)
                .build())
            .build();
        WorkManager.getInstance(context.getApplicationContext())
            .enqueueUniquePeriodicWork(WORK_NAME, ExistingPeriodicWorkPolicy.KEEP, request);
    }

    static void cancel(Context context) {
        WorkManager.getInstance(context.getApplicationContext()).cancelUniqueWork(WORK_NAME);
    }

    @NonNull
    @Override
    public Result doWork() {
        Context context = getApplicationContext();
        EvidenceUploadWorker.schedule(context);
        String recipient = PushBindingStore.owner(context);
        String generation = PushBindingStore.generation(context);
        boolean passiveConfigured = PassivePing.isConfigured(context);
        if (!passiveConfigured && recipient.isEmpty()) return Result.success();

        // Was this run roughly on time? The job is scheduled every fifteen
        // minutes, so anything past double that means the device froze KC rather
        // than the user going quiet — and a frozen guard that says nothing looks
        // identical to a person who has stopped moving. Three of those in a row
        // and KC gives up on being invisible and shows the ongoing notification,
        // which is the one thing these ROMs will not kill.
        if (passiveConfigured) PassivePing.recordWakeupPunctuality(context, isRunOnTime(context));

        // Charging is a liveness signal on every platform, background included
        // (human decision 2026-08-16). Android cannot deliver the broadcast to a
        // dead process, so the change is found here instead. Deliberately
        // outside the Usage Access gate: charging carries its own consent and
        // must not depend on a permission the user may never have granted.
        if (passiveConfigured) PassivePing.reconcilePowerState(context);

        // UsageStats passive ping backfill check
        boolean usageAllowed = PassivePing.isUsageStatsAllowed(context);
        boolean usageGranted = PassivePing.isUsageAccessGranted(context);
        if (usageAllowed && usageGranted) {
            PassiveEvidenceContract.Evidence evidence = PassivePing.queryLatestUsageEvidence(context);
            PassivePing.enqueueEvidence(context, evidence);
            long lastActive = PassivePing.queryLastActiveTime(context);
            long lastPing = PassivePing.lastPingAt(context);
            if (lastActive > lastPing) {
                android.util.Log.d(TAG, "NotifyWorker observed new user activity via UsageStats: " + lastActive + ". Triggering ping.");
                PassivePing.ping(context);

                // Keep the prompt until a server resolution arrives. Activity
                // may not satisfy this subject's optional guardian pattern rule.
            } else {
                // The silent branch. A worker that runs on time, holds the
                // permission and still reports nothing is indistinguishable
                // from a quiet person unless it says so here.
                android.util.Log.d(TAG, "usage look-back produced no new activity:"
                    + " lastActive=" + lastActive + " lastPing=" + lastPing
                    + " evidence=" + (evidence != null));
            }
        } else {
            android.util.Log.d(TAG, "usage look-back skipped:"
                + " allowed=" + usageAllowed + " granted=" + usageGranted);
        }

        AlertShadowCoverageReporter.reportIfOperational(context);

        // Countdown alarm: every worker run (about every 15 minutes, and on an FCM
        // wake) moves it to the server's next "是否平安" buffer. A run that cannot
        // reach the server leaves the scheduled alarm in place.
        StrongAlarm.refresh(context);

        if (recipient.isEmpty() || !NotificationManagerCompat.from(context).areNotificationsEnabled()) {
            return Result.success();
        }

        SharedPreferences pushPrefs = PushBindingStore.prefs(context);
        JSONObject secrets = PushBindingStore.activeSecrets(context);
        if (secrets == null) return Result.success();
        String base = secrets.optString("url", null);
        String token = secrets.optString("token", null);
        if (base == null || token == null) return Result.success();
        String since = pushPrefs.getString(KEY_SINCE, isoNow());

        HttpURLConnection conn = null;
        try {
            long t = System.currentTimeMillis() / 1000;
            String sig = PassivePing.calculateHMAC(String.valueOf(t), token);
            String url = base + "/functions/v1/notify-feed?token="
                + URLEncoder.encode(token, StandardCharsets.UTF_8.name())
                + "&t=" + t
                + "&sig=" + URLEncoder.encode(sig, StandardCharsets.UTF_8.name())
                + "&since=" + URLEncoder.encode(since, StandardCharsets.UTF_8.name());
            conn = (HttpURLConnection) new URL(url).openConnection();
            conn.setConnectTimeout(8000);
            conn.setReadTimeout(8000);
            conn.setRequestMethod("GET");
            int code = conn.getResponseCode();
            if (code == 429 || code >= 500) return Result.retry();
            if (code >= 400) return Result.success(); // auth problem: retrying won't help

            StringBuilder sb = new StringBuilder();
            InputStream stream = conn.getInputStream();
            try (BufferedReader reader =
                     new BufferedReader(new InputStreamReader(stream, StandardCharsets.UTF_8))) {
                String line;
                while ((line = reader.readLine()) != null) sb.append(line);
            }

            JSONObject payload = new JSONObject(sb.toString());
            JSONArray list = payload.optJSONArray("notifications");
            if (list == null || list.length() == 0) return Result.success();

            ensureChannel(context);
            String latest = since;
            for (int i = 0; i < list.length(); i++) {
                JSONObject n = list.getJSONObject(i);
                String id = n.optString("id", String.valueOf(i));
                String kind = n.optString("kind", "");
                JSONObject params = n.optJSONObject("params");
                String body = renderBody(kind, params, n.optString("body", ""));
                String owner = n.optString("recipient_id", "");
                if (recipient.equals(owner)) {
                    postNotification(context, id, n.optString("alert_id", null), owner, generation, body, kind);
                }
                String createdAt = n.optString("created_at", "");
                if (createdAt.compareTo(latest) > 0) latest = createdAt;
            }
            synchronized (PushBindingStore.class) {
                if (PushBindingStore.matches(context, recipient, generation)) {
                    pushPrefs.edit().putString(KEY_SINCE, latest).commit();
                }
            }
            return Result.success();
        } catch (Exception e) {
            android.util.Log.d(TAG, "notify poll failed", e);
            return Result.retry();
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    /** Package-visible so MainActivity can create the channel at app start: an
     *  FCM notification addressed to a channel that does not exist yet is
     *  demoted to a default-importance one, losing its heads-up and its sound. */
    static void ensureChannel(Context context) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;
        NotificationManager manager = context.getSystemService(NotificationManager.class);
        if (manager == null) return;
        NotificationChannel channel = new NotificationChannel(
            CHANNEL_ID,
            isZh() ? "守护提醒" : "Care alerts",
            NotificationManager.IMPORTANCE_HIGH);
        channel.setDescription(isZh()
            ? "异常沉默、关心确认与报平安任务的提醒"
            : "Unusual-silence, concern, and check-in task alerts");
        // Spelled out rather than left to the default: some OEM ROMs give a
        // channel no sound unless it asks, and this is the alert someone is
        // meant to be woken by.
        channel.setSound(
            android.media.RingtoneManager.getDefaultUri(
                android.media.RingtoneManager.TYPE_NOTIFICATION),
            new android.media.AudioAttributes.Builder()
                .setContentType(android.media.AudioAttributes.CONTENT_TYPE_SONIFICATION)
                .setUsage(android.media.AudioAttributes.USAGE_NOTIFICATION)
                .build());
        channel.enableVibration(true);
        channel.enableLights(true);
        channel.setLockscreenVisibility(android.app.Notification.VISIBILITY_PUBLIC);
        manager.createNotificationChannel(channel);
    }

    private static void postNotification(Context context, String id, String alertId, String recipient,
        String generation, String body, String kind) {
        synchronized (PushBindingStore.class) {
        if (!PushBindingStore.matches(context, recipient, generation)) return;
        Intent launch = context.getPackageManager()
            .getLaunchIntentForPackage(context.getPackageName());
        if (launch == null) return;
        launch.setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        // Mirrors the ?notifKind= query the service worker puts on the PWA's URL:
        // it lets the web layer raise the unlock prompt on the first frame rather
        // than after the network confirms an open alert.
        NotificationActionQueue.attach(launch, id, alertId, recipient, kind, "open", generation, PushBindingStore.bindingId(context));
        PendingIntent pending = PendingIntent.getActivity(
            context, id.hashCode(), launch,
            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);

        NotificationCompat.Builder builder = new NotificationCompat.Builder(context, CHANNEL_ID)
            .setSmallIcon(context.getApplicationInfo().icon)
            .setContentTitle("Keep Contact")
            .setContentText(body)
            .setStyle(new NotificationCompat.BigTextStyle().bigText(body))
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setAutoCancel(true)
            .setContentIntent(pending);

        // No one-tap "一切安好" action (human 2026-12-16): a strong notification
        // only brings the person to the 「是否平安」 page, where the long press is
        // the only answer. Tapping the notification opens that page.

        if (isSelfAddressed(kind)) {
            // A plain high-priority notification lands on the lock screen
            // silently and leaves the screen dark — observed 2026-08-01, where
            // the concern was only found after pressing the power button. A
            // full-screen intent is the one mechanism Android gives an app to
            // turn the screen on, and it is the honest description of what this
            // notification is: the subject must act before the alert escalates
            // to other people. Reserved for concern/self so that ordinary
            // updates never take over the screen.
            builder
                .setCategory(NotificationCompat.CATEGORY_ALARM)
                .setVisibility(NotificationCompat.VISIBILITY_PUBLIC);

            // Full-screen intent is a bonus, never the mechanism.
            //
            // From Android 14, USE_FULL_SCREEN_INTENT is only granted
            // automatically to apps whose core function is calling or alarms.
            // Everyone else has to ask Google Play for it, and a personal-safety
            // app is not a likely grant. Calling setFullScreenIntent() without
            // the grant does not fail loudly — the system quietly downgrades it
            // to an ordinary heads-up notification, which means a build can look
            // correct in review and behave differently on a tester's phone with
            // nobody able to tell which happened.
            //
            // So it is asked for only when it is actually available, and
            // everything this alert needs in order to work is carried by the
            // channel instead: IMPORTANCE_HIGH, an explicit sound, vibration,
            // lights and public lockscreen visibility. Those wake a phone on
            // every device and need no permission Google has to approve.
            if (canUseFullScreenIntent(context)) {
                builder.setFullScreenIntent(pending, true);
            }
        }
        try {
            // Tagged with the notification row id, matching the tag push-dispatch
            // puts on the alert push, so a poll that finds the same row still
            // unread replaces that notification instead of stacking a copy.
            NotificationManagerCompat.from(context).notify(id, 0, builder.build());
        } catch (SecurityException ignored) {
            // POST_NOTIFICATIONS revoked between the check and here.
        }
        }
    }

    private static boolean isZh() {
        return Locale.getDefault().getLanguage().startsWith("zh");
    }

    /** Mirrors the templates in public/sw.js so both channels speak identical copy. */
    private static String renderBody(String kind, JSONObject params, String fallback) {
        Map<String, String> dict = isZh() ? zh() : en();
        String tpl = dict.get(kind);
        if (tpl == null) {
            return fallback != null && !fallback.isEmpty()
                ? fallback
                : (isZh() ? "有新的守护提醒，请打开 App 查看。" : "New care alert — open the app.");
        }
        boolean targetIsRecipient =
            params != null && "true".equals(String.valueOf(params.opt("target_is_recipient")));
        if (targetIsRecipient && ("on_it".equals(kind) || "resolved".equals(kind))) {
            kind = kind + "_you";
            tpl = dict.get(kind);
        }
        // ADR-0046: a self reminder after a hold or a responder's 暂报平安 says why.
        String reason = params != null ? params.optString("reason", "") : "";
        if ("self".equals(kind) && ("activity_held".equals(reason) || "provisional_safe".equals(reason))) {
            String reasonTpl = dict.get("self_" + reason);
            if (reasonTpl != null) tpl = reasonTpl;
        }
        // ADR-0039 rev.1 / ADR-0040 rev.1 / ADR-0042: losing the device is not a missing
        // person, and a passive silent miss is worded as "KC lost contact". Legacy silence
        // alerts carry no cause and keep their original copy.
        String missKind = params != null ? params.optString("miss_kind", "") : "";
        String cause = params != null ? params.optString("cause", "") : "";
        boolean deviceLoss = "device_unreachable".equals(missKind) || "collection_restricted".equals(missKind);
        boolean passiveSilent = "passive_checkin_lost_contact".equals(cause) && "silent".equals(missKind);
        if (("group".equals(kind) || "community".equals(kind)) && (deviceLoss || passiveSilent)) {
            String deviceTpl = dict.get(kind + "_" + missKind);
            if (deviceTpl != null) tpl = deviceTpl;
        }
        String someone = isZh() ? "某位成员" : "A member";
        String name = params != null ? params.optString("name", someone) : someone;
        String actor = params != null ? params.optString("actor", someone) : someone;
        String target = params != null ? params.optString("target", someone) : someone;
        return tpl.replace("{name}", name.isEmpty() ? someone : name)
            .replace("{actor}", actor.isEmpty() ? someone : actor)
            .replace("{target}", target.isEmpty() ? someone : target);
    }

    private static Map<String, String> zh() {
        Map<String, String> d = new HashMap<>();
        d.put("self", "KC 想确认您平安。请打开 KC，按住“一切安好”3 秒。");
        d.put("group", "{name} 出现异常沉默，请尽快联系确认其安全。");
        d.put("community", "社区警示：{name} 长时间失联且其小组无人响应，请协助推动联系。");
        d.put("group_silent", "{name} 一直没有动静，KC 也联系不上。请尝试联系本人确认。");
        d.put("community_silent", "KC 与 {name} 持续失去联系且小组尚未响应，请协助联系。");
        d.put("group_device_unreachable", "{name} 的设备与 KC 失去联系，可能已关机或没电。请尝试联系本人确认。");
        d.put("community_device_unreachable", "KC 与 {name} 的设备持续失去联系且小组尚未响应，请协助联系。");
        d.put("group_collection_restricted", "KC 无法确认 {name} 的情况：设备上的检测被关闭了。请尝试联系本人。");
        d.put("community_collection_restricted", "KC 仍然无法确认 {name} 的情况且小组尚未响应，请协助联系。");
        d.put("terminal", "紧急：{name} 持续无响应。已为你解锁其地址与紧急联系人，请上门探视或协助报警。");
        d.put("on_it", "{actor} 正在跟进 {target} 的情况。");
        d.put("on_it_you", "{actor} 正在跟进你的情况。");
        d.put("resolved", "{target} 已确认安全，告警解除。");
        d.put("resolved_you", "你已确认安全，告警解除。");
        d.put("self_activity_held", "检测到你在使用手机。请打开「是否平安」页面长按确认，告警才会解除。");
        d.put("self_provisional_safe", "{actor} 已暂报你平安。请打开「是否平安」页面长按确认，告警才会解除。");
        d.put("activity_held", "检测到 {target} 有新活动，告警暂停升级，等本人确认平安。");
        d.put("provisional_safe", "{actor} 已暂报 {target} 平安，等本人确认。");
        d.put("task_invite", "{name} 为你设置了报平安任务，请打开 App 确认是否接受。");
        d.put("task_due", "到点报平安啦，点开 App 完成确认。");
        d.put("task_missed", "{name} 未完成定时报平安，请关注。");
        d.put("task_accepted", "{name} 接受了你设置的报平安任务。");
        d.put("task_declined", "{name} 拒绝了你设置的报平安任务。");
        d.put("task_updated", "你的报平安任务已被修改，请留意新的时间安排。");
        d.put("test", "这是一条测试通知，用来确认推送是否出声、醒目。");
        d.put("concern", "{name} 在关心你，请打开 App 完成解锁报平安。");
        return d;
    }

    private static Map<String, String> en() {
        Map<String, String> d = new HashMap<>();
        d.put("self", "KC is checking on your safety. Open KC and hold I am safe for 3 seconds.");
        d.put("group", "{name} has gone unusually silent. Please reach out and make sure they are safe.");
        d.put("community", "Community alert: {name} is unreachable and their group has not responded.");
        d.put("group_silent", "{name} has had no activity and KC can't reach them. Please try reaching them.");
        d.put("community_silent", "KC is still out of contact with {name} and their group has not responded. Please help reach them.");
        d.put("group_device_unreachable", "KC lost contact with {name}'s device — it may be switched off or out of battery. Please try reaching them.");
        d.put("community_device_unreachable", "KC is still out of contact with {name}'s device and their group has not responded. Please help reach them.");
        d.put("group_collection_restricted", "KC can't check on {name}: detection was turned off on their device. Please try reaching them.");
        d.put("community_collection_restricted", "KC still can't check on {name} and their group has not responded. Please help reach them.");
        d.put("terminal", "URGENT: {name} is unresponsive. Their address and emergency contact are unlocked for you.");
        d.put("on_it", "{actor} is following up on {target}.");
        d.put("on_it_you", "{actor} is following up on you.");
        d.put("resolved", "{target} is confirmed safe. Alert resolved.");
        d.put("resolved_you", "You are confirmed safe. Alert resolved.");
        d.put("self_activity_held", "KC sees you using your phone. Open the Are you safe? page and hold to confirm; only that clears the alert.");
        d.put("self_provisional_safe", "{actor} reported you safe for now. Open the Are you safe? page and hold to confirm; only that clears the alert.");
        d.put("activity_held", "{target} is active again. Escalation is paused until they confirm they are safe.");
        d.put("provisional_safe", "{actor} reported {target} safe for now. Waiting for {target} to confirm.");
        d.put("task_invite", "{name} set up a check-in task for you. Open the app to accept or decline.");
        d.put("task_due", "Time to check in — open the app to confirm.");
        d.put("task_missed", "{name} missed a scheduled check-in. Please look in on them.");
        d.put("task_accepted", "{name} accepted your check-in task.");
        d.put("task_declined", "{name} declined your check-in task.");
        d.put("task_updated", "Your check-in task was changed. Please note the new schedule.");
        d.put("test", "This is a test notification — checking whether push is audible and prominent.");
        d.put("concern", "{name} is checking on you — please open the app and check in.");
        return d;
    }

    private static String isoNow() {
        return new java.text.SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'", Locale.US) {{
            setTimeZone(java.util.TimeZone.getTimeZone("UTC"));
        }}.format(new java.util.Date());
    }
}
