# 手机自动化与实时状态实施计划

**目标**　桌面 TwinkleBot 通过 Mobile MCP 操作用户已授权的手机。安卓支持 USB 连接及安全的无线接续，手机显示当前自动化的简短进度，并能回到 TwinkleBot 查看会话。

**架构**　桌面向用户展示本机已连接的调试设备，通过 Android 的 TLS 配对流程建立无线通道。Bot 沿用现有 Mobile MCP 工具发现、调用及权限检查。安卓应用通过已授权 ADB 通道接收进度，iOS 应用从现有实时连接接收进度并更新 ActivityKit。

## 范围和平台验证

| 平台 | 控制连接 | 进度界面 |
| --- | --- | --- |
| 安卓 11+ | USB 调试或 Android 官方 TLS 无线调试 | 安卓 16+ 使用系统 Live Updates 能力，系统拒绝提升或较旧版本使用可更新的通知 |
| OPPO、Xiaomi、vivo | 使用同一安卓配对机制，按实际系统配置探测能力 | 探测系统提升资格，系统决定通知出现在胶囊、状态栏还是通知中心 |
| iPhone | Mobile MCP 的 Apple 设备或模拟器驱动及设备信任 | iOS 16.2+ 可创建本地 Live Activity，带灵动岛的设备及锁屏显示由系统控制 |

Android 11+ 的 TLS 配对依赖手机的无线调试授权和一次性配对码。通过已授权 USB 协助读取配对面板时，只识别系统无线调试窗口和明确的数字/端点字段。遇到厂商界面没有提供该字段或系统要求用户实际确认时，保留可操作的手工路径。无线端点必须已授权、能独立执行探测且确认属于当前手机，界面才提示可拔线。iOS 进程挂起后没有稳定执行时间，跨挂起刷新和远程启动需要签名的推送能力、ActivityKit 令牌与 APNs 服务，本地版本只验收仍有执行时间的路径。

安卓状态定向发往正在操作的设备，通知点击回到 TwinkleBot。iOS 本地状态跟随已选中的会话，由当前会话所在的已启用客户端显示。

## UI 和交互

- 桌面在技能商店 Mobile MCP 详情加入「连接手机」，展示 USB、无线、等待系统授权、离线四种状态。连接失败时保留 USB 和配对输入，缺少 adb 时显示安装路径和已配置 Mobile MCP 的状态。
- 点击无线配对后优先使用已连接设备完成受支持的 USB 协助，必要时显示「配对地址」「配对码」，配对后按系统发现验证连接地址。配对码只保留在内存，不进提示词、会话历史、日志或偏好。
- 状态界面只在真实的 Mobile MCP 设备操作开始后创建。内容是已经面向用户的进度摘要，限长并清除控制字符，无摘要时使用本地化短句。单次任务只使用一条可更新状态，结束、停止或断连时清理；显示由手机独立开关控制。
- Pen 当前没有可用的画布连接，采用仓库现有设置行、按钮与反馈样式，通过桌面窗口和手机视口验证布局。

## 并行任务和验收

1. **宿主机 ADB 与设置入口**　实现 `src/lib/mobile-automation-adb.ts`、`src/server/routes/mobile-automation.ts` 和 Mobile MCP 详情界面。ADB 只使用固定参数的子进程调用、超时和输出上限。端点限制在本地网络，设备 ID 必须来自 ADB，配对接口仅允许同源的本机桌面连接并校验启用状态。配对错误、双连接、未授权、多设备和 TLS 探测用模拟 ADB 测试，真机验证后再提示可拔线。
2. **会话进度转发**　从已过权限检查的设备调用建立会话状态，只发布进度、结束等有限字段。安卓通过显式组件广播给对应调试设备。iOS 从实时通道送入原生插件。验证多设备、并发、空摘要、停止、旧事件和回放，保留现有 MCP 策略断言。
3. **安卓通知**　实现 `MobileAutomationActivity` Capacitor 插件与只接受 Android shell 权限的广播接收器。受保护广播动作 `com.twinklebot.mobile.MOBILE_AUTOMATION_ACTIVITY`，参数 `payload` 为 UTF‑8 JSON 的 base64url。字段 `statusId,title,body,phase`，`phase` 取 `running` 或 `end`。用户开启后按任务更新同一通知，支持 Android 16 提升资格探测、屏幕隐私和自动过期。验收 build、实际通知更新、关闭开关清理和未启用时无通知。
4. **iOS ActivityKit**　实现同名 Capacitor 插件与 Widget Extension。桥协议为 `getCapabilities()` → `{surface: "ios-live-activity" | "android-live-update" | "android-notification" | "unavailable", enabled: boolean}`，`setEnabled({enabled})` → `{enabled}`，`update({statusId,title,body,phase:"running"})`、`end({statusId})` → `{displayed:boolean}`。实现锁屏和灵动岛的紧凑与展开状态，限制为用户可见进度，清理完成状态。
5. **集成和本地安装**　跑 TypeScript、单测、受影响 E2E、Gradle 与 Xcode 校验。确认当前应用标识、签名和用户数据位置后覆盖验证。手机签名冲突时保留现有安装，使用兼容的签名或测试模拟器。启动并确认本机正在运行本次构建。未连接的系统标注验证缺口。

## 参考

- [Android Debug Bridge 无线调试](https://developer.android.com/tools/adb)
- [Mobile MCP 设备支持](https://github.com/mobile-next/mobile-mcp)
- [Android Live Updates](https://developer.android.com/develop/ui/views/notifications/live-update)
- [Apple ActivityKit](https://developer.apple.com/documentation/activitykit/displaying-live-data-with-live-activities)
- [ActivityKit 推送更新](https://developer.apple.com/documentation/activitykit/starting-and-updating-live-activities-with-activitykit-push-notifications)
