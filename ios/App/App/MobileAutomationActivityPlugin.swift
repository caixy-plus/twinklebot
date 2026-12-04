import ActivityKit
import Capacitor
import Foundation
import UIKit

@objc(MobileAutomationActivityPlugin)
public final class MobileAutomationActivityPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "MobileAutomationActivityPlugin"
    public let jsName = "MobileAutomationActivity"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "getCapabilities", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setEnabled", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "update", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "end", returnType: CAPPluginReturnPromise),
    ]

    private let enabledKey = "mobileAutomationActivityEnabled"
    @MainActor private var lastOperation: Task<Void, Never>?

    public override func load() {
        super.load()
        NotificationCenter.default.addObserver(
            self,
            selector: #selector(clearExpiredActivitiesOnResume),
            name: UIApplication.didBecomeActiveNotification,
            object: nil
        )
        clearExpiredActivitiesOnResume()
    }

    private func enqueue(_ operation: @escaping @MainActor () async -> Void) {
        DispatchQueue.main.async {
            let previous = self.lastOperation
            self.lastOperation = Task { @MainActor in
                await previous?.value
                await operation()
            }
        }
    }

    @objc func getCapabilities(_ call: CAPPluginCall) {
        enqueue {
            let available = self.supportsLiveActivities
            call.resolve([
                "surface": available ? "ios-live-activity" : "unavailable",
                "enabled": available && UserDefaults.standard.bool(forKey: self.enabledKey),
            ])
        }
    }

    @objc func setEnabled(_ call: CAPPluginCall) {
        let requested = call.getBool("enabled") == true
        enqueue {
            let enabled = requested && self.supportsLiveActivities
            UserDefaults.standard.set(enabled, forKey: self.enabledKey)
            if !enabled, #available(iOS 16.2, *) {
                for activity in Activity<AutomationActivityAttributes>.activities {
                    await activity.end(nil, dismissalPolicy: .immediate)
                }
            }
            call.resolve(["enabled": enabled])
        }
    }

    @objc func update(_ call: CAPPluginCall) {
        guard let statusId = validStatusId(call), call.getString("phase") == "running" else {
            call.resolve(["displayed": false])
            return
        }
        let title = cleanText(call.getString("title"), limit: 48)
        let body = cleanText(call.getString("body"), limit: 140)
        enqueue {
            guard #available(iOS 16.2, *),
                  self.supportsLiveActivities,
                  UserDefaults.standard.bool(forKey: self.enabledKey),
                  !title.isEmpty else {
                call.resolve(["displayed": false])
                return
            }

            let content = ActivityContent(
                state: AutomationActivityAttributes.ContentState(title: title, body: body),
                staleDate: Date().addingTimeInterval(120)
            )
            if let existing = Activity<AutomationActivityAttributes>.activities.first(where: {
                $0.attributes.statusId == statusId && ($0.activityState == .active || $0.activityState == .stale)
            }) {
                await existing.update(content)
                call.resolve(["displayed": true])
                return
            }
            guard UIApplication.shared.applicationState == .active else {
                call.resolve(["displayed": false])
                return
            }

            do {
                _ = try Activity.request(
                    attributes: AutomationActivityAttributes(statusId: statusId),
                    content: content,
                    pushType: nil
                )
                call.resolve(["displayed": true])
            } catch {
                call.resolve(["displayed": false])
            }
        }
    }

    @objc func end(_ call: CAPPluginCall) {
        guard let statusId = validStatusId(call) else {
            call.resolve(["displayed": false])
            return
        }
        enqueue {
            guard #available(iOS 16.2, *) else {
                call.resolve(["displayed": false])
                return
            }
            let activities = Activity<AutomationActivityAttributes>.activities.filter {
                $0.attributes.statusId == statusId
            }
            for activity in activities {
                await activity.end(nil, dismissalPolicy: .immediate)
            }
            call.resolve(["displayed": !activities.isEmpty])
        }
    }

    @MainActor private var supportsLiveActivities: Bool {
        if #available(iOS 16.2, *) {
            return ActivityAuthorizationInfo().areActivitiesEnabled
        }
        return false
    }

    @objc private func clearExpiredActivitiesOnResume() {
        enqueue {
            guard #available(iOS 16.2, *) else { return }
            let now = Date()
            for activity in Activity<AutomationActivityAttributes>.activities {
                if activity.activityState == .stale || (activity.content.staleDate ?? .distantFuture) <= now {
                    await activity.end(nil, dismissalPolicy: .immediate)
                }
            }
        }
    }

    private func validStatusId(_ call: CAPPluginCall) -> String? {
        guard let value = call.getString("statusId"),
              !value.isEmpty, value.utf8.count <= 256,
              value.rangeOfCharacter(from: .controlCharacters) == nil else { return nil }
        return value
    }

    private func cleanText(_ text: String?, limit: Int) -> String {
        let bounded = String((text ?? "").prefix(limit * 4))
        let separated = bounded.components(separatedBy: .controlCharacters).joined(separator: " ")
        return String(separated.split(whereSeparator: \.isWhitespace).joined(separator: " ").prefix(limit))
    }
}
