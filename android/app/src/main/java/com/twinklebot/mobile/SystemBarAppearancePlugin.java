package com.twinklebot.mobile;

import android.content.res.Configuration;
import android.graphics.Color;
import android.os.Build;
import android.view.Window;

import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsControllerCompat;

import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

@CapacitorPlugin(name = "SystemBarAppearance")
public class SystemBarAppearancePlugin extends Plugin {
    private static final int DARK_BACKGROUND = Color.rgb(22, 22, 22);

    private Boolean dark;

    @PluginMethod
    public void set(PluginCall call) {
        Boolean appearance = call.getBoolean("dark");
        if (appearance == null) {
            call.reject("Expected a dark appearance flag");
            return;
        }
        getBridge().executeOnMainThread(() -> {
            dark = appearance;
            applyAppearance();
            call.resolve();
        });
    }

    @Override
    protected void handleOnConfigurationChanged(Configuration newConfig) {
        // Apply after Capacitor's SystemBars plugin restores the system theme.
        getBridge().executeOnMainThread(this::applyAppearance);
    }

    @SuppressWarnings("deprecation")
    private void applyAppearance() {
        if (dark == null || getActivity() == null) return;

        Window window = getActivity().getWindow();
        int background = dark ? DARK_BACKGROUND : Color.WHITE;
        // Older WebViews are inset by Capacitor, exposing this native surface.
        window.getDecorView().setBackgroundColor(background);
        WindowInsetsControllerCompat bars = WindowCompat.getInsetsController(window, window.getDecorView());
        bars.setAppearanceLightStatusBars(!dark);
        bars.setAppearanceLightNavigationBars(!dark);
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.VANILLA_ICE_CREAM) {
            window.setStatusBarColor(background);
            window.setNavigationBarColor(Build.VERSION.SDK_INT >= Build.VERSION_CODES.O ? background : DARK_BACKGROUND);
        }
    }
}
