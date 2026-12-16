package com.keepcontact.app;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

/** The strong "是否平安" alarm fired, or its "停止响铃" action was pressed. See StrongAlarm. */
public class StrongAlarmReceiver extends BroadcastReceiver {
    @Override
    public void onReceive(Context context, Intent intent) {
        if (intent == null || intent.getAction() == null) return;
        if (StrongAlarm.ACTION_FIRE.equals(intent.getAction())) {
            StrongAlarm.onFire(context);
        } else if (StrongAlarm.ACTION_STOP.equals(intent.getAction())) {
            // Stops the sound only. Not 一切平安 (human 2026-12-16): the
            // 「是否平安」 page still opens the next time KC is in front.
            StrongAlarm.stopRinging(context);
        }
    }
}
