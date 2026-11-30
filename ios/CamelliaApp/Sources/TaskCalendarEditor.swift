import EventKit
import EventKitUI
import SwiftUI

struct TaskCalendarEditor: View {
    let draft: TaskCalendarDraft
    let chinese: Bool
    @Environment(\.dismiss) private var dismiss
    @State private var store = EKEventStore()
    @State private var allowed: Bool?

    var body: some View {
        Group {
            if allowed == true {
                CalendarEventEditor(draft: draft, store: store) { dismiss() }
            } else if allowed == false {
                VStack(spacing: 12) {
                    Text(chinese ? "请在系统设置中允许 Camellia 访问日历。" : "Allow Camellia to access your calendar in system settings.")
                    Button(chinese ? "关闭" : "Close") { dismiss() }.frame(minHeight: 44)
                }.padding(20)
            } else {
                ProgressView()
            }
        }
        .task {
            if #available(iOS 17, *) {
                // The system editor can save a new event without granting access to the app.
                allowed = true
            } else {
                allowed = (try? await store.requestAccess(to: .event)) == true
            }
        }
    }
}

private struct CalendarEventEditor: UIViewControllerRepresentable {
    let draft: TaskCalendarDraft
    let store: EKEventStore
    let onClose: () -> Void

    func makeUIViewController(context: Context) -> EKEventEditViewController {
        let event = EKEvent(eventStore: store)
        event.title = draft.title
        event.notes = draft.notes
        event.startDate = draft.start
        event.endDate = draft.start.addingTimeInterval(15 * 60)
        event.timeZone = draft.timeZone
        event.addAlarm(EKAlarm(relativeOffset: 0))
        if let repeatUntil = draft.repeatUntil {
            event.addRecurrenceRule(EKRecurrenceRule(recurrenceWith: .daily, interval: 1, end: EKRecurrenceEnd(end: repeatUntil)))
        }
        if #unavailable(iOS 17) { event.calendar = store.defaultCalendarForNewEvents }
        let controller = EKEventEditViewController()
        controller.eventStore = store
        controller.event = event
        controller.editViewDelegate = context.coordinator
        return controller
    }

    func updateUIViewController(_ controller: EKEventEditViewController, context: Context) {}
    func makeCoordinator() -> Coordinator { Coordinator(onClose: onClose) }

    final class Coordinator: NSObject, EKEventEditViewDelegate {
        let onClose: () -> Void

        init(onClose: @escaping () -> Void) { self.onClose = onClose }

        func eventEditViewController(_ controller: EKEventEditViewController, didCompleteWith action: EKEventEditViewAction) {
            onClose()
        }
    }
}
