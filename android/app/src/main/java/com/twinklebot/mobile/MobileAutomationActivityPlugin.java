package com.twinklebot.mobile;

import android.Manifest;
import android.os.Build;
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;

@CapacitorPlugin(
    name = "MobileAutomationActivity",
    permissions = @Permission(alias = "notifications", strings = Manifest.permission.POST_NOTIFICATIONS)
)
public final class MobileAutomationActivityPlugin extends Plugin {
    private boolean enableRequested;

    @PluginMethod
    public void getCapabilities(PluginCall call) {
        call.resolve(new JSObject().put("surface", MobileAutomationNotifications.surface(getContext()))
                .put("enabled", MobileAutomationNotifications.isEnabled(getContext())));
    }

    @PluginMethod
    public void setEnabled(PluginCall call) {
        getBridge().executeOnMainThread(() -> {
            enableRequested = Boolean.TRUE.equals(call.getBoolean("enabled"));
            if (enableRequested && Build.VERSION.SDK_INT >= 33
                    && getPermissionState("notifications") != PermissionState.GRANTED) {
                requestPermissionForAlias("notifications", call, "notificationsPermissionResult");
                return;
            }
            resolveEnabled(call, enableRequested);
        });
    }

    @PermissionCallback
    private void notificationsPermissionResult(PluginCall call) {
        resolveEnabled(call, enableRequested && getPermissionState("notifications") == PermissionState.GRANTED);
    }

    private void resolveEnabled(PluginCall call, boolean enabled) {
        call.resolve(new JSObject().put("enabled", MobileAutomationNotifications.setEnabled(getContext(), enabled)));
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
