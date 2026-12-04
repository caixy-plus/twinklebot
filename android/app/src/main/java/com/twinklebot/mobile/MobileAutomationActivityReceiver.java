package com.twinklebot.mobile;

import android.app.Activity;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.util.Base64;
import org.json.JSONException;
import org.json.JSONObject;
import java.nio.charset.StandardCharsets;

public final class MobileAutomationActivityReceiver extends BroadcastReceiver {
    static final String ACTION = "com.twinklebot.mobile.MOBILE_AUTOMATION_ACTIVITY";
    private static final int MAX_PAYLOAD_BYTES = 4096;

    @Override
    public void onReceive(Context context, Intent intent) {
        if (!ACTION.equals(intent.getAction()) || intent.getComponent() == null) return;
        if (apply(context, intent.getStringExtra("payload")) && isOrderedBroadcast()) {
            setResultCode(Activity.RESULT_OK);
        }
    }

    static boolean apply(Context context, String payload) {
        if (payload == null || payload.length() > MAX_PAYLOAD_BYTES || !payload.matches("[A-Za-z0-9_-]+")) return false;
        try {
            String raw = new String(Base64.decode(payload, Base64.URL_SAFE | Base64.NO_WRAP | Base64.NO_PADDING), StandardCharsets.UTF_8);
            JSONObject status = new JSONObject(raw);
            if (!(status.opt("statusId") instanceof String id) || !MobileAutomationNotifications.validId(id)) return false;
            if ("end".equals(status.opt("phase"))) {
                MobileAutomationNotifications.end(context, id);
                return true;
            }
            return "running".equals(status.opt("phase")) && status.opt("title") instanceof String title
                    && status.opt("body") instanceof String body && MobileAutomationNotifications.update(context, id, title, body);
        } catch (IllegalArgumentException | JSONException ignored) {
            // Invalid input cannot create an activity.
            return false;
        }
    }

    public static final class DismissedReceiver extends BroadcastReceiver {
        @Override
        public void onReceive(Context context, Intent intent) {
            if (intent.getData() == null) return;
            String id = intent.getData().getSchemeSpecificPart();
            if (MobileAutomationNotifications.validId(id)) MobileAutomationNotifications.dismiss(context, id);
        }
    }
}
