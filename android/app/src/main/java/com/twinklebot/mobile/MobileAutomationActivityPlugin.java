package com.twinklebot.mobile;

import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.content.SharedPreferences;
import android.provider.Settings;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

@CapacitorPlugin(name = "MobileAutomationActivity")
public final class MobileAutomationActivityPlugin extends Plugin {
    private final SharedPreferences.OnSharedPreferenceChangeListener permissionChanged = (prefs, key) -> {
        if (MobileAutomationNotifications.LIVE_UPDATE_PERMISSION.equals(key)
                && MobileAutomationNotifications.needsLiveUpdatePermission(getContext())) {
            notifyListeners("liveUpdatePermissionNeeded", new JSObject());
        }
    };

    @Override
    public void load() {
        MobileAutomationNotifications.preferences(getContext()).registerOnSharedPreferenceChangeListener(permissionChanged);
    }

    @Override
    protected void handleOnDestroy() {
        MobileAutomationNotifications.preferences(getContext()).unregisterOnSharedPreferenceChangeListener(permissionChanged);
    }

    @PluginMethod
    public void getCapabilities(PluginCall call) {
        call.resolve(new JSObject().put("surface", MobileAutomationNotifications.surface(getContext()))
                .put("enabled", MobileAutomationNotifications.canShow(getContext()))
                .put("automatic", true)
                .put("needsLiveUpdatePermission", MobileAutomationNotifications.needsLiveUpdatePermission(getContext())));
    }

    @PluginMethod
    public void respondToLiveUpdatePermission(PluginCall call) {
        getBridge().executeOnMainThread(() -> {
            if (MobileAutomationNotifications.needsLiveUpdatePermission(getContext())) {
                MobileAutomationNotifications.preferences(getContext()).edit()
                        .putString(MobileAutomationNotifications.LIVE_UPDATE_PERMISSION, "answered").apply();
                if (Boolean.TRUE.equals(call.getBoolean("openSettings"))) {
                    openNotificationSettings(Settings.ACTION_APP_NOTIFICATION_PROMOTION_SETTINGS,
                            Settings.ACTION_APP_NOTIFICATION_SETTINGS);
                }
            }
            call.resolve();
        });
    }

    private void openNotificationSettings(String... actions) {
        for (String action : actions) {
            try {
                getActivity().startActivity(new Intent(action)
                        .putExtra(Settings.EXTRA_APP_PACKAGE, getContext().getPackageName()));
                return;
            } catch (ActivityNotFoundException | SecurityException ignored) {
                // Some Android variants expose promotion inside the general app notification settings.
            }
        }
    }

    @PluginMethod
    public void update(PluginCall call) {
        getBridge().executeOnMainThread(() -> {
            boolean displayed = "running".equals(call.getString("phase"))
                    && MobileAutomationNotifications.update(getContext(),
                            call.getString("statusId"), call.getString("title"), call.getString("body"));
            call.resolve(new JSObject().put("displayed", displayed));
        });
    }

    @PluginMethod
    public void end(PluginCall call) {
        getBridge().executeOnMainThread(() -> {
            MobileAutomationNotifications.end(getContext(), call.getString("statusId"));
            call.resolve(new JSObject().put("displayed", false));
        });
    }
}
