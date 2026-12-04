package com.twinklebot.mobile;

import android.os.Build;
import android.os.Bundle;
import android.view.Display;
import android.view.View;
import android.view.Window;
import android.view.WindowManager;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        WebUpdaterPlugin.prepareBeforeBridgeCreate(this);
        registerPlugin(LanDiscoveryPlugin.class);
        registerPlugin(QrScannerPlugin.class);
        registerPlugin(SystemBarAppearancePlugin.class);
        registerPlugin(WebUpdaterPlugin.class);
        registerPlugin(MobileAutomationActivityPlugin.class);
        super.onCreate(savedInstanceState);
        WebUpdaterPlugin.bindBridge(getBridge());
        enableHighestRefreshRate();
    }

    @Override
    public void onResume() {
        super.onResume();
        enableHighestRefreshRate();
    }

    @Override
    public void onWindowFocusChanged(boolean hasFocus) {
        super.onWindowFocusChanged(hasFocus);
        if (hasFocus) {
            enableHighestRefreshRate();
        }
    }

    @SuppressWarnings("deprecation")
    private void enableHighestRefreshRate() {
        try {
            Window window = getWindow();
            if (window == null) return;
            Display display = null;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                display = getDisplay();
            }
            if (display == null && getWindowManager() != null) {
                display = getWindowManager().getDefaultDisplay();
            }
            if (display == null) return;

            Display.Mode currentMode = display.getMode();
            Display.Mode[] supportedModes = display.getSupportedModes();
            if (currentMode == null || supportedModes == null || supportedModes.length == 0) return;

            Display.Mode bestMode = currentMode;
            for (Display.Mode mode : supportedModes) {
                if (mode.getPhysicalWidth() == currentMode.getPhysicalWidth()
                        && mode.getPhysicalHeight() == currentMode.getPhysicalHeight()
                        && mode.getRefreshRate() > bestMode.getRefreshRate()) {
                    bestMode = mode;
                }
            }

            WindowManager.LayoutParams lp = window.getAttributes();
            if (lp.preferredDisplayModeId != bestMode.getModeId()
                    || Math.abs(lp.preferredRefreshRate - bestMode.getRefreshRate()) > 0.1f) {
                lp.preferredDisplayModeId = bestMode.getModeId();
                lp.preferredRefreshRate = bestMode.getRefreshRate();
                window.setAttributes(lp);
            }

            if (Build.VERSION.SDK_INT >= 35) {
                View decorView = window.getDecorView();
                if (decorView != null) {
                    decorView.setRequestedFrameRate(bestMode.getRefreshRate());
                }
                if (getBridge() != null && getBridge().getWebView() != null) {
                    getBridge().getWebView().setRequestedFrameRate(bestMode.getRefreshRate());
                }
            }
        } catch (Throwable ignored) {
            // Keep default refresh rate on devices that reject display mode hints.
        }
    }
}
