import ActivityKit
import SwiftUI
import WidgetKit

@main
struct AutomationActivityWidget: Widget {
    var body: some WidgetConfiguration {
        ActivityConfiguration(for: AutomationActivityAttributes.self) { context in
            HStack(alignment: .top, spacing: 12) {
                icon(stale: context.isStale)
                    .imageScale(.large)
                    .frame(width: 32, height: 32)
                VStack(alignment: .leading, spacing: 4) {
                    Text(verbatim: context.isStale ? waitingTitle : context.state.title).font(.headline)
                    if !context.isStale, !context.state.body.isEmpty {
                        Text(verbatim: context.state.body)
                            .font(.subheadline)
                            .foregroundStyle(.secondary)
                            .lineLimit(3)
                    }
                }
                Spacer(minLength: 0)
            }
            .padding(16)
            .activityBackgroundTint(Color(uiColor: .secondarySystemBackground))
        } dynamicIsland: { context in
            DynamicIsland {
                DynamicIslandExpandedRegion(.leading) {
                    icon(stale: context.isStale)
                }
                DynamicIslandExpandedRegion(.center) {
                    Text(verbatim: context.isStale ? waitingTitle : context.state.title)
                        .font(.headline)
                        .lineLimit(1)
                }
                DynamicIslandExpandedRegion(.bottom) {
                    if !context.isStale, !context.state.body.isEmpty {
                        Text(verbatim: context.state.body)
                            .font(.subheadline)
                            .lineLimit(3)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }
                }
            } compactLeading: {
                icon(stale: context.isStale)
            } compactTrailing: {
                let preview = context.state.body.isEmpty
                    ? context.state.title : context.state.body
                Text(verbatim: context.isStale ? "…" : String(preview.prefix(8)))
                    .font(.caption2)
                    .lineLimit(1)
                    .frame(maxWidth: 56, alignment: .trailing)
            } minimal: {
                icon(stale: context.isStale)
            }
            .keylineTint(.cyan)
        }
    }

    private var waitingTitle: String {
        Locale.current.language.languageCode?.identifier == "zh" ? "等待状态更新" : "Waiting for updates"
    }

    private func icon(stale: Bool) -> some View {
        Image(systemName: "iphone")
            .foregroundStyle(stale ? Color.secondary : Color.cyan)
            .accessibilityHidden(true)
    }
}
