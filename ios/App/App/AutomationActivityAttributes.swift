import ActivityKit

@available(iOS 16.2, *)
struct AutomationActivityAttributes: ActivityAttributes {
    struct ContentState: Codable, Hashable {
        let title: String
        let body: String
    }

    let statusId: String
}
