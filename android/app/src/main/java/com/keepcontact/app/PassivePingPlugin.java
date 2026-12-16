package com.keepcontact.app;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.os.PowerManager;
import android.provider.Settings;
import androidx.core.content.ContextCompat;
import androidx.core.app.NotificationManagerCompat;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

@CapacitorPlugin(name = "PassivePing")
public class PassivePingPlugin extends Plugin {
    private BroadcastReceiver chargingReceiver;

    @Override
    public void load() {
        NotificationActionQueue.listen(() -> notifyListeners("notificationActionPending", new JSObject()));
        NotificationActionQueue.capture(getContext(), getActivity().getIntent());
        EvidenceUploadWorker.schedule(getContext());
    }

    @PluginMethod
    public void configurePushNotifications(PluginCall call) {
        String owner = call.getString("recipientUserId");
        if (!NotificationActionQueue.isUuid(owner)) { call.reject("recipientUserId is required"); return; }
        try {
            String generation = PushBindingStore.configure(getContext(), owner, call.getString("pushBindingId"),
                call.getString("revokeSecret"), call.getString("supabaseUrl"), call.getString("anonKey"),
                call.getString("token"), call.getString("legacyToken"));
            NotifyWorker.schedule(getContext());
            JSObject result = new JSObject();
            result.put("generation", generation);
            call.resolve(result);
        } catch (Exception exception) { call.reject("Unable to configure push binding", exception); }
    }

    @PluginMethod
    public void clearPushNotifications(PluginCall call) {
        try {
            PushBindingStore.clear(getContext());
            NotifyWorker.cancel(getContext());
            call.resolve();
        } catch (Exception exception) { call.reject("Unable to clear push binding", exception); }
    }

    @PluginMethod
    public void getPendingNotificationActions(PluginCall call) {
        JSObject result = new JSObject();
        result.put("actions", NotificationActionQueue.pending(getContext()));
        call.resolve(result);
    }

    @PluginMethod
    public void completeNotificationAction(PluginCall call) {
        String eventId = call.getString("eventId");
        String generation = call.getString("generation");
        if (eventId == null || generation == null) { call.reject("eventId and generation are required"); return; }
        NotificationActionQueue.complete(getContext(), eventId, generation);
        call.resolve();
    }

    @PluginMethod
    public void configure(PluginCall call) {
        String supabaseUrl = call.getString("supabaseUrl");
        String token = call.getString("token");
        String clientId = call.getString("clientId");
        String appVersion = call.getString("appVersion");
        String collectorContract = call.getString("collectorContract");
        String evidenceBindingId = call.getString("bindingId");
        String evidenceCredential = call.getString("evidenceCredential");
        String evidenceCollectorContract = call.getString("evidenceCollectorContract");
        Boolean allowChargingValue = call.getBoolean("allowCharging");
        Boolean allowUsageStatsValue = call.getBoolean("allowUsageStats");
        Boolean allowActivityRecognitionValue = call.getBoolean("allowActivityRecognition");

        boolean allowCharging = allowChargingValue != null && allowChargingValue;
        boolean allowUsageStats = allowUsageStatsValue != null && allowUsageStatsValue;
        boolean allowActivityRecognition = allowActivityRecognitionValue != null && allowActivityRecognitionValue;

        if (supabaseUrl == null || token == null || token.length() == 0) {
            call.reject("supabaseUrl and token are required");
            return;
        }

        PassivePing.configure(
            getContext(), supabaseUrl, token, allowCharging, allowUsageStats,
            allowActivityRecognition, clientId, appVersion, collectorContract,
            evidenceBindingId, evidenceCredential, evidenceCollectorContract);
        PushBindingStore.configureFeed(getContext(), supabaseUrl, token);
        refreshEventReceiver();

        // Logged in + configured -> keep the background notification poll alive.
        NotifyWorker.schedule(getContext());
        JSObject result = new JSObject();
        result.put("evidenceConfigured", PassivePing.isEvidenceConfigured(getContext()));
        call.resolve(result);
    }

    @PluginMethod
    public void clear(PluginCall call) {
        unregisterEventReceiver();
        PassivePing.clear(getContext());
        call.resolve(new JSObject());
    }

    /** Android 13+ runtime request for POST_NOTIFICATIONS. */
    @PluginMethod
    public void requestNotificationPermission(PluginCall call) {
        if (android.os.Build.VERSION.SDK_INT >= 33) {
            getContext().getSharedPreferences("kc.passive", Context.MODE_PRIVATE)
                .edit().putBoolean("notificationPermissionRequested", true).apply();
            android.app.Activity activity = getActivity();
            if (activity != null &&
                androidx.core.content.ContextCompat.checkSelfPermission(
                    getContext(), "android.permission.POST_NOTIFICATIONS")
                    != android.content.pm.PackageManager.PERMISSION_GRANTED) {
                androidx.core.app.ActivityCompat.requestPermissions(
                    activity, new String[] { "android.permission.POST_NOTIFICATIONS" }, 9010);
            }
        }
        call.resolve(new JSObject());
    }

    /** Reads the effective OS notification setting, including user revocation. */
    @PluginMethod
    public void getNotificationPermissionStatus(PluginCall call) {
        boolean granted = NotificationManagerCompat.from(getContext()).areNotificationsEnabled();
        boolean canRequest = false;
        if (!granted && android.os.Build.VERSION.SDK_INT >= 33) {
            boolean requested = getContext()
                .getSharedPreferences("kc.passive", Context.MODE_PRIVATE)
                .getBoolean("notificationPermissionRequested", false);
            android.app.Activity activity = getActivity();
            canRequest = !requested || (activity != null &&
                androidx.core.app.ActivityCompat.shouldShowRequestPermissionRationale(
                    activity, "android.permission.POST_NOTIFICATIONS"));
        }
        JSObject ret = new JSObject();
        ret.put("granted", granted);
        ret.put("canRequest", canRequest);
        call.resolve(ret);
    }

    /** Opens the app-specific notification page after the runtime prompt is spent. */
    @PluginMethod
    public void openNotificationSettings(PluginCall call) {
        int sdk = android.os.Build.VERSION.SDK_INT;
        Intent intent = notificationSettingsIntent(sdk);
        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        try {
            getContext().startActivity(intent);
        } catch (android.content.ActivityNotFoundException exception) {
            // Some OEM Android 8+ builds omit the notification-specific page.
            Intent fallback = applicationDetailsSettingsIntent();
            fallback.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            getContext().startActivity(fallback);
        }
        call.resolve(new JSObject());
    }

    /** Opens this app's general settings page for capabilities without a
     * dedicated Android settings screen (for example OEM background limits). */
    @PluginMethod
    public void openAppSettings(PluginCall call) {
        Intent intent = applicationDetailsSettingsIntent();
        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        try {
            getContext().startActivity(intent);
            call.resolve(new JSObject());
        } catch (Exception exception) {
            call.reject("unable to open app settings", exception);
        }
    }

    static String notificationSettingsActionForSdk(int sdk) {
        return sdk >= 26
            ? Settings.ACTION_APP_NOTIFICATION_SETTINGS
            : Settings.ACTION_APPLICATION_DETAILS_SETTINGS;
    }

    private Intent notificationSettingsIntent(int sdk) {
        if (sdk < 26) return applicationDetailsSettingsIntent();
        Intent intent = new Intent(notificationSettingsActionForSdk(sdk));
        intent.putExtra(Settings.EXTRA_APP_PACKAGE, getContext().getPackageName());
        return intent;
    }

    private Intent applicationDetailsSettingsIntent() {
        Intent intent = new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS);
        intent.setData(android.net.Uri.fromParts("package", getContext().getPackageName(), null));
        return intent;
    }

    /**
     * Hands a URL to whatever browser the user actually uses, as a separate task.
     *
     * The updater used to open the APK in a Chrome Custom Tab, which is a browser
     * living inside this app rather than a browser of its own. A file downloaded
     * there belongs to nobody the system trusts to install it: on most builds the
     * download completes and offers no way to open it, so the update quietly dies
     * at the last step.
     *
     * Sent out to the real browser, the download is Chrome's. Chrome offers to
     * open it, hands it to the package installer, and Play Protect scans it on the
     * way in. The permission that matters -- install from unknown sources -- is
     * then one the user grants to Chrome, which many have already done, instead of
     * one this app would have to hold.
     *
     * Deliberately not REQUEST_INSTALL_PACKAGES. Self-installing would need a
     * Play-restricted permission justified at review, spent on the sideload
     * channel that ADR-0039 is retiring in favour of the Play build.
     */
    @PluginMethod
    public void openExternalUrl(PluginCall call) {
        String url = call.getString("url");
        if (url == null || url.trim().isEmpty()) {
            call.reject("url is required");
            return;
        }
        try {
            Intent intent = new Intent(Intent.ACTION_VIEW, android.net.Uri.parse(url));
            // The WebView's activity is not a browser task; without this the
            // browser would be pushed onto our back stack and closing it would
            // land the user somewhere they did not come from.
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            getContext().startActivity(intent);
            call.resolve(new JSObject());
        } catch (Exception exception) {
            // A device with no browser at all is possible. Rejecting lets the web
            // layer fall back rather than leaving the button dead with no reason.
            call.reject("no external handler for url", exception);
        }
    }

    @PluginMethod
    public void pingApp(PluginCall call) {
        PassivePing.pingApp(getContext());
        call.resolve(new JSObject());
    }

    /** Which notification kind opened the app, read once and cleared. Empty
     *  string means the app was opened some other way. Lets the web layer raise
     *  the unlock prompt on the first frame instead of after a round-trip. */
    @PluginMethod
    public void consumeLaunchNotificationKind(PluginCall call) {
        android.app.Activity activity = getActivity();
        if (activity != null && activity.getIntent() != null) {
            activity.getIntent().removeExtra(NotifyWorker.EXTRA_NOTIF_KIND);
            activity.getIntent().removeExtra(NotifyWorker.EXTRA_ACK_SAFE);
        }
        JSObject ret = new JSObject();
        ret.put("kind", "");
        ret.put("ackSafe", false);
        call.resolve(ret);
    }

    /** Fetch the device's FCM registration token (empty string when Google
     *  services are unavailable — e.g. GMS-less Chinese ROMs — or Firebase is
     *  not configured). The web layer uploads it via the register_fcm_token RPC.
     *  Without this method the whole FCM wake path is dead: the JS call rejects,
     *  no token is ever registered, and push-dispatch has nothing to wake — which
     *  is exactly what happened between 784daa4 and this restore. The iOS half
     *  (KcPassivePingPlugin.swift) registers the same JS name, so both platforms
     *  land in push_tokens through one interface. */
    @PluginMethod
    public void getFcmToken(PluginCall call) {
        String owner = PushBindingStore.owner(getContext());
        String generation = PushBindingStore.generation(getContext());
        if (owner.isEmpty()) { call.resolve(new JSObject().put("token", "")); return; }
        try {
            com.google.firebase.messaging.FirebaseMessaging.getInstance()
                .getToken()
                .addOnCompleteListener(task -> {
                    JSObject ret = new JSObject();
                    ret.put("token",
                        PushBindingStore.matches(getContext(), owner, generation) && task.isSuccessful()
                            && task.getResult() != null ? task.getResult() : "");
                    call.resolve(ret);
                });
        } catch (Exception e) {
            JSObject ret = new JSObject();
            ret.put("token", "");
            call.resolve(ret);
        }
    }

    // —— Strong "是否平安" alarm (StrongAlarm) ——
    // Same JS names as iOS KcStrongAlarm. Status calls resolve, never reject.

    private JSObject strongAlarmStatus() {
        try {
            return JSObject.fromJSONObject(StrongAlarm.status(getContext()));
        } catch (org.json.JSONException e) {
            JSObject fallback = new JSObject();
            fallback.put("supported", false);
            fallback.put("authorization", "unknown");
            return fallback;
        }
    }

    private void resolveStrongAlarmAfter(PluginCall call, Runnable work) {
        new Thread(() -> {
            try { work.run(); } catch (RuntimeException ignored) { /* status still tells the truth */ }
            call.resolve(strongAlarmStatus());
        }, "kc-strong-alarm").start();
    }

    @PluginMethod
    public void getStrongAlarmStatus(PluginCall call) {
        call.resolve(strongAlarmStatus());
    }

    /** Android: opens "Alarms & reminders" when the exact-alarm grant is missing. */
    @PluginMethod
    public void requestStrongAlarmAuthorization(PluginCall call) {
        if (!StrongAlarm.canScheduleExact(getContext())
            && android.os.Build.VERSION.SDK_INT >= android.os.Build.VERSION_CODES.S) {
            Intent intent = new Intent(Settings.ACTION_REQUEST_SCHEDULE_EXACT_ALARM,
                android.net.Uri.parse("package:" + getContext().getPackageName()));
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            try { getContext().startActivity(intent); } catch (Exception ignored) { /* status shows inexact */ }
        }
        call.resolve(strongAlarmStatus());
    }

    /** Android 14+: the per-app "full-screen notifications" switch. */
    @PluginMethod
    public void openFullScreenIntentSettings(PluginCall call) {
        Intent intent;
        if (android.os.Build.VERSION.SDK_INT >= 34) {
            intent = new Intent(Settings.ACTION_MANAGE_APP_USE_FULL_SCREEN_INTENT,
                android.net.Uri.parse("package:" + getContext().getPackageName()));
        } else {
            intent = new Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS)
                .putExtra(Settings.EXTRA_APP_PACKAGE, getContext().getPackageName());
        }
        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        try {
            getContext().startActivity(intent);
        } catch (Exception e) {
            Intent details = new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                android.net.Uri.parse("package:" + getContext().getPackageName()));
            details.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            try { getContext().startActivity(details); } catch (Exception ignored) { /* nothing else to open */ }
        }
        call.resolve(strongAlarmStatus());
    }

    @PluginMethod
    public void configureStrongAlarm(PluginCall call) {
        String secret = call.getString("secret");
        String url = call.getString("supabaseUrl");
        String anon = call.getString("anonKey");
        if (secret == null || url == null || anon == null) {
            call.reject("secret, supabaseUrl and anonKey are required");
            return;
        }
        StrongAlarm.configure(getContext(), secret, url, anon);
        StrongAlarm.ensureChannel(getContext());
        resolveStrongAlarmAfter(call, () -> StrongAlarm.refresh(getContext()));
    }

    @PluginMethod
    public void refreshStrongAlarm(PluginCall call) {
        resolveStrongAlarmAfter(call, () -> StrongAlarm.refresh(getContext()));
    }

    @PluginMethod
    public void answerStrongAlarm(PluginCall call) {
        StrongAlarm.answer(getContext());
        resolveStrongAlarmAfter(call, () -> StrongAlarm.refresh(getContext()));
    }

    @PluginMethod
    public void testStrongAlarm(PluginCall call) {
        Double seconds = call.getDouble("seconds");
        StrongAlarm.ensureChannel(getContext());
        StrongAlarm.test(getContext(), seconds == null ? 120 : seconds);
        call.resolve(strongAlarmStatus());
    }

    @PluginMethod
    public void clearStrongAlarm(PluginCall call) {
        StrongAlarm.clear(getContext());
        call.resolve(strongAlarmStatus());
    }

    // —— Usage Stats Permission Bridge ——

    @PluginMethod
    public void isUsageStatsEnabled(PluginCall call) {
        JSObject ret = new JSObject();
        ret.put("enabled", PassivePing.isUsageAccessGranted(getContext()));
        call.resolve(ret);
    }

    @PluginMethod
    public void openUsageStatsSettings(PluginCall call) {
        Intent intent = new Intent(Settings.ACTION_USAGE_ACCESS_SETTINGS);
        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        getContext().startActivity(intent);
        call.resolve(new JSObject());
    }

    // —— Activity Recognition Permission Bridge ——

    @PluginMethod
    public void isActivityRecognitionEnabled(PluginCall call) {
        JSObject ret = new JSObject();
        ret.put("enabled", PassivePing.isActivityRecognitionGranted(getContext()));
        call.resolve(ret);
    }

    @PluginMethod
    public void requestActivityRecognitionPermission(PluginCall call) {
        if (android.os.Build.VERSION.SDK_INT >= 29) {
            android.app.Activity activity = getActivity();
            if (activity != null &&
                androidx.core.content.ContextCompat.checkSelfPermission(
                    getContext(), "android.permission.ACTIVITY_RECOGNITION")
                    != android.content.pm.PackageManager.PERMISSION_GRANTED) {
                androidx.core.app.ActivityCompat.requestPermissions(
                    activity, new String[] { "android.permission.ACTIVITY_RECOGNITION" }, 9020);
            }
        }
        call.resolve(new JSObject());
    }

    /** Current guard mode, and whether KC is waiting to ask about becoming visible. */
    @PluginMethod
    public void getGuardMode(PluginCall call) {
        Context context = getContext();
        JSObject result = new JSObject();
        result.put("mode", PassivePing.guardMode(context));
        result.put("demotionPending", PassivePing.isDemotionPending(context));
        call.resolve(result);
    }

    /** The user's answer to that request. */
    @PluginMethod
    public void resolveGuardDemotion(PluginCall call) {
        Boolean accepted = call.getBoolean("accepted");
        PassivePing.resolveDemotion(getContext(), Boolean.TRUE.equals(accepted));
        JSObject result = new JSObject();
        result.put("mode", PassivePing.guardMode(getContext()));
        call.resolve(result);
    }

    /**
     * Whether the system will let KC wake up while the device is idle.
     *
     * This is what makes the silent guard possible: with the exemption, the
     * fifteen-minute look-back keeps running and no ongoing notification is
     * needed. Without it, Doze can defer the wake-up for hours, and a guard that
     * cannot wake is indistinguishable from a user who has stopped moving.
     */
    @PluginMethod
    public void isBatteryExempt(PluginCall call) {
        JSObject result = new JSObject();
        result.put("exempt", isIgnoringBatteryOptimizations());
        call.resolve(result);
    }

    /**
     * Asks for the exemption through the system dialog — one tap, no hunting
     * through Settings.
     *
     * Google lists health monitors among the acceptable reasons to request this,
     * which is what KC is. The screen that explains why must be shown before
     * this is called: a bare system prompt asking to run in the background
     * forever, with no context, is one most people decline.
     */
    @PluginMethod
    public void requestBatteryExemption(PluginCall call) {
        Context context = getContext();
        JSObject result = new JSObject();
        if (isIgnoringBatteryOptimizations()) {
            result.put("exempt", true);
            call.resolve(result);
            return;
        }
        try {
            Intent intent = new Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS);
            intent.setData(android.net.Uri.parse("package:" + context.getPackageName()));
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            context.startActivity(intent);
        } catch (Exception e) {
            // Some ROMs remove the dialog. The battery settings page is the next
            // best thing; failing that the caller still gets a clean false.
            try {
                Intent fallback = new Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS);
                fallback.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                context.startActivity(fallback);
            } catch (Exception ignored) {
                // Nothing to open; the guard falls back to persistent mode on its own.
            }
        }
        // The user answers in the system dialog after this returns, so the result
        // reports the state as it stands now; callers re-read it on resume.
        result.put("exempt", isIgnoringBatteryOptimizations());
        call.resolve(result);
    }

    private boolean isIgnoringBatteryOptimizations() {
        Context context = getContext();
        PowerManager pm = (PowerManager) context.getSystemService(Context.POWER_SERVICE);
        if (pm == null) return false;
        return pm.isIgnoringBatteryOptimizations(context.getPackageName());
    }

    /** Best-effort deep link to the OEM autostart whitelist (MIUI/HyperOS), falling back
     *  to the app-details page. */
    @PluginMethod
    public void openAutostartSettings(PluginCall call) {
        Context context = getContext();
        Intent miui = new Intent();
        miui.setClassName(
            "com.miui.securitycenter",
            "com.miui.permcenter.autostart.AutoStartManagementActivity");
        miui.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        try {
            context.startActivity(miui);
        } catch (Exception e) {
            Intent fallback = new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS);
            fallback.setData(android.net.Uri.parse("package:" + context.getPackageName()));
            fallback.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            context.startActivity(fallback);
        }
        call.resolve(new JSObject());
    }

    /** Guard liveness: returns status of permissions and foreground service liveness. */
    @PluginMethod
    public void getGuardStatus(PluginCall call) {
        Context context = getContext();
        JSObject ret = new JSObject();
        boolean usageGranted = PassivePing.isUsageAccessGranted(context);
        boolean activityGranted = PassivePing.isActivityRecognitionGranted(context);
        boolean serviceActive = PassivePing.serviceConnectedAt(context) > 0;

        ret.put("enabled", serviceActive);
        ret.put("connectedAt", PassivePing.serviceConnectedAt(context));
        // Use the last queryable active event time from UsageStats as the lastEventAt
        ret.put("lastEventAt", PassivePing.queryLastActiveTime(context));
        ret.put("lastPingAt", PassivePing.lastPingAt(context));
        ret.put("usageGranted", usageGranted);
        ret.put("activityGranted", activityGranted);
        // Heartbeat/service liveness is not evidence liveness. Expose the
        // credential state so Android cannot render a heartbeat-only install
        // as fully ready after a legacy binding attempt failed.
        ret.put("evidenceConfigured", PassivePing.isEvidenceConfigured(context));
        call.resolve(ret);
    }

    // Keep legacy Accessibility methods as no-ops to avoid breaking old code if referenced
    @PluginMethod
    public void openAccessibilitySettings(PluginCall call) {
        call.resolve(new JSObject());
    }

    @PluginMethod
    public void isAccessibilityEnabled(PluginCall call) {
        JSObject ret = new JSObject();
        ret.put("enabled", false);
        call.resolve(ret);
    }

    @Override
    protected void handleOnResume() {
        EvidenceUploadWorker.schedule(getContext());
        notifyListeners("notificationActionPending", new JSObject());
        refreshEventReceiver();
        PassivePing.updateBackgroundServices(getContext());
        PassivePing.pingApp(getContext());
    }

    @Override
    protected void handleOnDestroy() {
        NotificationActionQueue.listen(null);
        unregisterEventReceiver();
    }

    private void refreshEventReceiver() {
        unregisterEventReceiver();
        Context context = getContext();

        IntentFilter chargingFilter = PassivePing.chargingIntentFilter(context);
        if (chargingFilter.countActions() > 0) {
            chargingReceiver = buildReceiver();
            if (android.os.Build.VERSION.SDK_INT >= 33) {
                context.registerReceiver(chargingReceiver, chargingFilter, Context.RECEIVER_EXPORTED);
            } else {
                context.registerReceiver(chargingReceiver, chargingFilter);
            }
        }
    }

    private BroadcastReceiver buildReceiver() {
        return new BroadcastReceiver() {
            @Override
            public void onReceive(Context receiverContext, Intent intent) {
                if (intent == null) return;
                String action = intent.getAction();
                android.util.Log.d("KeepContactPassive", "receiver onReceive: " + action);
                PassivePing.recordPowerBroadcast(receiverContext, action);
                if (PassivePing.shouldPingForAction(receiverContext, action)) {
                    PassivePing.ping(receiverContext);
                }
            }
        };
    }

    private void unregisterEventReceiver() {
        chargingReceiver = unregister(chargingReceiver);
    }

    private BroadcastReceiver unregister(BroadcastReceiver receiver) {
        if (receiver == null) return null;
        try {
            getContext().unregisterReceiver(receiver);
        } catch (IllegalArgumentException ignored) {
            // Already unregistered
        }
        return null;
    }
}
