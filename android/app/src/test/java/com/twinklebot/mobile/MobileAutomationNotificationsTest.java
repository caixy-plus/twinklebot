package com.twinklebot.mobile;

import org.junit.Test;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

public class MobileAutomationNotificationsTest {
    @Test
    public void statusIdRejectsForeignCharactersAndOversizedValues() {
        assertTrue(MobileAutomationNotifications.validId("mobile:s_session-1.2"));
        assertFalse(MobileAutomationNotifications.validId(null));
        assertFalse(MobileAutomationNotifications.validId(""));
        assertFalse(MobileAutomationNotifications.validId("run with spaces"));
        assertFalse(MobileAutomationNotifications.validId("run/chapter"));
        assertFalse(MobileAutomationNotifications.validId("s".repeat(161)));
    }

    @Test
    public void progressTextKeepsUnicodeWholeAndDropsControlCharacters() {
        String input = "手机\n进度\u001f\u202e✨完成";
        assertEquals("手机 进度✨", MobileAutomationNotifications.cleanText(input, 6));
        assertEquals("👍", MobileAutomationNotifications.cleanText("👍好", 1));
        assertEquals("", MobileAutomationNotifications.cleanText(null, 60));
    }

    @Test
    public void compactProgressUsesTheCurrentSummaryAndFitsTheStatusChip() {
        assertEquals("正在打开抖音", MobileAutomationNotifications.compactProgress("正在打开抖音并读取页面"));
        assertEquals("继续浏览视频", MobileAutomationNotifications.compactProgress("继续浏览视频"));
        assertEquals("检查当前画面", MobileAutomationNotifications.compactProgress("检查当前画面并确认状态"));
    }
}
