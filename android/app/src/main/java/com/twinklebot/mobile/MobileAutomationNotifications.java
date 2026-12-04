package com.twinklebot.mobile;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.net.Uri;
import android.os.Build;
import android.service.notification.StatusBarNotification;
import androidx.core.app.NotificationCompat;
import java.util.Map;
import java.util.regex.Pattern;

final class MobileAutomationNotifications {
    private static final String CHANNEL = "mobile_automation_activity";
    private static final String TAG_PREFIX = "mobile_automation:";
    private static final int NOTIFICATION_ID = 1;
    private static final long TIMEOUT_MS = 120_000;
    private static final long DISMISSAL_TTL_MS = 8 * 60 * 60 * 1000L;
    private static final String DISMISSED_PREFIX = "dismissed:";
    private static final Pattern STATUS_ID = Pattern.compile("[A-Za-z0-9._:-]{1,160}");

    private MobileAutomationNotifications() {}

    private static SharedPreferences preferences(Context context) {
        return context.getSharedPreferences("mobile_automation_activity", Context.MODE_PRIVATE);
    }

    static boolean validId(String id) {
        return id != null && STATUS_ID.matcher(id).matches();
    }

    static boolean canShow(Context context) {
        NotificationManager manager = context.getSystemService(NotificationManager.class);
        if (manager == null || !manager.areNotificationsEnabled()) return false;
        if (Build.VERSION.SDK_INT < 26) return true;
        NotificationChannel channel = manager.getNotificationChannel(CHANNEL);
        return channel == null || channel.getImportance() != NotificationManager.IMPORTANCE_NONE;
    }

    static boolean isEnabled(Context context) {
        return preferences(context).getBoolean("enabled", false) && canShow(context);
    }

    static boolean setEnabled(Context context, boolean requested) {
        boolean enabled = requested && canShow(context);
        preferences(context).edit().putBoolean("enabled", enabled).apply();
        if (!enabled) {
            NotificationManager manager = context.getSystemService(NotificationManager.class);
            if (manager != null) {
                for (StatusBarNotification item : manager.getActiveNotifications()) {
                    if (item.getId() == NOTIFICATION_ID && item.getTag() != null && item.getTag().startsWith(TAG_PREFIX)) {
                        manager.cancel(item.getTag(), NOTIFICATION_ID);
                    }
                }
            }
        }
        return enabled;
    }

    private static boolean canPromote(NotificationManager manager) {
        return Build.VERSION.SDK_INT >= 36 && manager.canPostPromotedNotifications();
    }

    static String surface(Context context) {
        NotificationManager manager = context.getSystemService(NotificationManager.class);
        if (manager == null) return "unavailable";
        if (canPromote(manager)) {
            NotificationChannel channel = manager.getNotificationChannel(CHANNEL);
            if (channel == null || channel.getImportance() > NotificationManager.IMPORTANCE_MIN) return "android-live-update";
        }
        return "android-notification";
    }

    static boolean update(Context context, String id, String rawTitle, String rawBody) {
        if (!validId(id) || !isEnabled(context) || wasDismissed(context, id)) return false;
        String title = cleanText(rawTitle, 60);
        String body = cleanText(rawBody, 220);
        if (title.isEmpty() || body.isEmpty()) return false;
        NotificationManager manager = context.getSystemService(NotificationManager.class);
        if (manager == null) return false;
        if (Build.VERSION.SDK_INT >= 26) {
            NotificationChannel channel = new NotificationChannel(CHANNEL,
                    context.getString(R.string.mobile_automation_activity_channel), NotificationManager.IMPORTANCE_LOW);
            channel.setLockscreenVisibility(Notification.VISIBILITY_PRIVATE);
            channel.setShowBadge(false);
            manager.createNotificationChannel(channel);
        }

        PendingIntent open = PendingIntent.getActivity(context, 0,
                new Intent(context, MainActivity.class).setAction(Intent.ACTION_MAIN)
                        .addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_SINGLE_TOP),
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        PendingIntent dismiss = PendingIntent.getBroadcast(context, 0,
                new Intent(context, MobileAutomationActivityReceiver.DismissedReceiver.class)
                        .setData(Uri.fromParts("twinklebot-automation", id, null)),
                PendingIntent.FLAG_IMMUTABLE);

        Notification shadow = new NotificationCompat.Builder(context, CHANNEL)
                .setSmallIcon(R.drawable.ic_mobile_automation)
                .setContentTitle(context.getString(R.string.mobile_automation_activity_channel))
                .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
                .build();
        NotificationCompat.Builder notification = new NotificationCompat.Builder(context, CHANNEL)
                .setSmallIcon(R.drawable.ic_mobile_automation)
                .setContentTitle(title)
                .setContentText(body)
                .setStyle(new NotificationCompat.BigTextStyle().bigText(body))
                .setContentIntent(open)
                .setDeleteIntent(dismiss)
                .setPublicVersion(shadow)
                .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
                .setOnlyAlertOnce(true)
                .setOngoing(true)
                .setShowWhen(false)
                .setTimeoutAfter(TIMEOUT_MS)
                .setPriority(NotificationCompat.PRIORITY_LOW);
        if (canPromote(manager)) {
            notification.setRequestPromotedOngoing(true)
                    .setShortCriticalText(context.getString(R.string.mobile_automation_activity_short));
        }
        try {
            manager.notify(TAG_PREFIX + id, NOTIFICATION_ID, notification.build());
            return true;
        } catch (SecurityException ignored) {
            // System permissions can change between the check and posting.
            return false;
        }
    }

    static void end(Context context, String id) {
        if (!validId(id)) return;
        NotificationManager manager = context.getSystemService(NotificationManager.class);
        if (manager != null) manager.cancel(TAG_PREFIX + id, NOTIFICATION_ID);
    }

    static void dismiss(Context context, String id) {
        SharedPreferences prefs = preferences(context);
        long now = System.currentTimeMillis();
        SharedPreferences.Editor editor = prefs.edit();
        for (Map.Entry<String, ?> item : prefs.getAll().entrySet()) {
            if (item.getKey().startsWith(DISMISSED_PREFIX) && item.getValue() instanceof Long
                    && now - (Long) item.getValue() > DISMISSAL_TTL_MS) editor.remove(item.getKey());
        }
        editor.putLong(DISMISSED_PREFIX + id, now).apply();
    }

    private static boolean wasDismissed(Context context, String id) {
        long date = preferences(context).getLong(DISMISSED_PREFIX + id, 0);
        return date > 0 && System.currentTimeMillis() - date <= DISMISSAL_TTL_MS;
    }

    static String cleanText(String text, int limit) {
        if (text == null) return "";
        StringBuilder result = new StringBuilder();
        int count = 0;
        for (int offset = 0; offset < text.length() && count < limit;) {
            int symbol = text.codePointAt(offset);
            offset += Character.charCount(symbol);
            if (symbol == '\n' || symbol == '\r' || symbol == '\t') symbol = ' ';
            if (Character.isISOControl(symbol) || (symbol >= 0x202A && symbol <= 0x202E)
                    || (symbol >= 0x2066 && symbol <= 0x2069)) continue;
            result.appendCodePoint(symbol);
            count++;
        }
        return result.toString().trim();
    }
}
