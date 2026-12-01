import Foundation

struct TaskCalendarDraft: Identifiable {
    let id: String
    let title: String
    let notes: String
    let start: Date
    let timeZone: TimeZone
    let repeatUntil: Date?
    let nextCheckOnly: Bool

    init?(task: RemoteTask, now: Date = Date()) {
        guard ["scheduled", "running", "paused"].contains(task.status), task.pauseReason != "invalid-settings" else { return nil }
        let remaining = (task.maxRuns > 0 ? task.maxRuns : 1) - task.runs
        guard remaining > 0 else { return nil }
        let notes = task.instruction.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let heading = notes.split(maxSplits: 1, whereSeparator: \.isNewline).first else { return nil }
        let firstLine = String(heading).trimmingCharacters(in: .whitespaces)
        let deadline = task.expiresAt > 0 ? Self.date(task.expiresAt) : .distantFuture
        let next = Self.date(task.nextRunAt)

        switch task.scheduleType {
        case "daily":
            guard let zone = TimeZone(identifier: task.timeZone),
                  let dates = Self.dailyDates(task.dailyTime, zone: zone, now: now, next: next, deadline: deadline, remaining: remaining)
            else { return nil }
            start = dates.first
            repeatUntil = dates.first == dates.last ? nil : dates.last
            timeZone = zone
        case "once", "interval":
            let at = task.scheduleType == "once" ? Self.parseInstant(task.runAt) : next
            guard let at, at > now, at < deadline else { return nil }
            start = at
            repeatUntil = nil
            timeZone = .current
        default:
            return nil
        }
        id = task.id
        title = firstLine.count > 80 ? String(firstLine.prefix(80)) + "…" : firstLine
        self.notes = notes
        nextCheckOnly = task.scheduleType == "interval"
    }

    private static func date(_ milliseconds: Int64) -> Date {
        Date(timeIntervalSince1970: Double(milliseconds) / 1000)
    }

    private static func parseInstant(_ value: String) -> Date? {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        if let date = formatter.date(from: value) { return date }
        formatter.formatOptions = [.withInternetDateTime]
        return formatter.date(from: value)
    }

    private static func dailyDates(_ time: String, zone: TimeZone, now: Date, next: Date, deadline: Date, remaining: Int)
        -> (first: Date, last: Date)? {
        let parts = time.split(separator: ":", omittingEmptySubsequences: false)
        guard parts.count == 2, let hour = Int(parts[0]), let minute = Int(parts[1]),
              (0...23).contains(hour), (0...59).contains(minute) else { return nil }
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = zone
        let today = calendar.startOfDay(for: now)
        var first: Date?, last: Date?
        var count = 0
        for day in 0...366 {
            guard count < remaining, let shifted = calendar.date(byAdding: .day, value: day, to: today) else { break }
            let date = calendar.startOfDay(for: shifted)
            if date >= deadline { break }
            for policy in [Calendar.RepeatedTimePolicy.first, .last] {
                guard let at = calendar.nextDate(after: date.addingTimeInterval(-1),
                        matching: DateComponents(hour: hour, minute: minute, second: 0),
                        matchingPolicy: .strict, repeatedTimePolicy: policy),
                      calendar.isDate(date, inSameDayAs: at), at > now, at >= next, at < deadline else { continue }
                first = first ?? at
                last = at
                count += 1
                break
            }
        }
        guard let first, let last else { return nil }
        return (first, last)
    }
}
