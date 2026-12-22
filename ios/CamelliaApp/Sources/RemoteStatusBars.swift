import SwiftUI

/// The two state strips that sit directly above the composer.
///
/// Both are drawn from the conversation snapshot the desktop already sends with
/// every reply, so neither needs a request of its own — which is why they are
/// here rather than behind a button. They are pinned above the composer instead
/// of scrolled with the transcript because everything on them is actionable:
/// a pause, a resume, a removal.
///
/// Android puts the same two bars in the same place, and its own comment says so
/// ("Goal and scheduled-task state sits directly above the composer").
struct RemoteStatusBars: View {
    @EnvironmentObject private var model: AppModel

    var body: some View {
        VStack(spacing: 6) {
            if model.isArchivedConversation {
                ArchivedConversationCard()
            } else {
                if model.transcript.showsGoal, let goal = model.transcript.automation?.goal {
                    GoalCard(goal: goal)
                }
                let tasks = model.transcript.automation?.tasks ?? []
                if !tasks.isEmpty {
                    ScheduledTasksEntry(count: tasks.count)
                }
                if !model.transcript.queue.isEmpty {
                    QueueCard(entries: model.transcript.queue)
                }
            }
        }
    }
}

/// A conversation the computer archived while this phone was reading it.
///
/// The desktop keeps the transcript readable and sends a read permission, so
/// the detail page must not look like lost access. It says what happened and
/// offers the one command that is still meaningful here: restore. Restoring is
/// a normal archive command against this conversation's own sequence.
private struct ArchivedConversationCard: View {
    @EnvironmentObject private var model: AppModel

    var body: some View {
        HStack(spacing: 10) {
            VStack(alignment: .leading, spacing: 2) {
                Text("已在电脑归档")
                    .font(.caption.weight(.medium))
                    .foregroundColor(Palette.ink)
                Text("聊天记录仍保留，这里是只读状态。")
                    .font(.caption2)
                    .foregroundColor(Palette.muted)
            }
            Spacer(minLength: 8)
            if model.transcript.canRestoreArchived {
                Button("恢复会话") { model.restoreOpenConversation() }
                    .font(.caption.weight(.medium))
                    .buttonStyle(.plain)
                    .foregroundColor(Palette.accent)
                    .frame(minHeight: 40)
                    .padding(.horizontal, 10)
                    .background(Capsule(style: .continuous).fill(Palette.background))
                    .disabled(model.commandBusy || model.hasPendingDetailOperation)
                    .accessibilityLabel("恢复这个归档会话")
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .background(RoundedRectangle(cornerRadius: Palette.smallRadius, style: .continuous)
            .fill(Palette.surface))
        .padding(.horizontal, 8)
    }
}

/// A goal the desktop is working towards on its own.
private struct GoalCard: View {
    let goal: RemoteGoal
    @EnvironmentObject private var model: AppModel

    var body: some View {
        HStack(spacing: 10) {
            Text(LocalizedStringKey(label))
                .font(.caption)
                .foregroundColor(goal.isRunning ? Palette.accent : Palette.muted)
                .lineLimit(1)
            Text(goal.objective)
                .font(.subheadline)
                .foregroundColor(Palette.ink)
                .lineLimit(1)
                .truncationMode(.tail)
            Spacer(minLength: 8)
            if goal.verificationRejected || goal.verificationInconclusive {
                Button("仅重试核查") {
                    model.controlGoalRetryVerification()
                }
                .font(.caption.weight(.medium))
                .buttonStyle(.plain)
                .foregroundColor(Palette.ink)
                .padding(.horizontal, 10)
                .padding(.vertical, 6)
                .frame(minHeight: 40)
                .background(Capsule(style: .continuous).fill(Palette.surface))
                .accessibilityLabel(model.usesChinese ? "仅重试核查：\(goal.objective)" : "Retry verification only: \(goal.objective)")
            }
            if goal.roundsStarted > 0 {
                Text("\(goal.roundsStarted)")
                    .font(.caption2)
                    .foregroundColor(Palette.muted)
            }
            // Only the live phases are actionable: a completed goal is the
            // desktop's business, and a blocked one resumes from the same
            // control as a paused one.
            if goal.phase == "active" || goal.phase == "blocked" {
                Button(goal.isRunning ? "暂停" : "恢复") {
                    model.controlGoal(goal.isRunning)
                }
                .font(.caption.weight(.medium))
                .buttonStyle(.plain)
                .foregroundColor(Palette.ink)
                .padding(.horizontal, 10)
                .padding(.vertical, 6)
                .frame(minHeight: 40)
                .background(Capsule(style: .continuous).fill(Palette.surface))
                .accessibilityLabel(model.usesChinese
                    ? "\(goal.isRunning ? "暂停" : "恢复")目标：\(goal.objective)"
                    : "\(goal.isRunning ? "Pause" : "Resume") goal: \(goal.objective)")
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .background(RoundedRectangle(cornerRadius: Palette.smallRadius, style: .continuous)
            .fill(Palette.surface))
        .padding(.horizontal, 8)
    }

    private var label: String {
        if goal.verificationRejected { return "独立核查未通过" }
        if goal.verificationInconclusive { return "核查未完成" }
        if goal.isComplete { return "目标已完成" }
        if goal.isBlocked { return "目标受阻" }
        return goal.isRunning ? "目标进行中" : "目标已暂停"
    }
}

/// One scheduled task the desktop will run again on an interval.
private struct ScheduledTasksEntry: View {
    let count: Int
    @EnvironmentObject private var model: AppModel
    @State private var showing = false

    var body: some View {
        Button { showing = true } label: {
            HStack(spacing: 8) {
                Image(systemName: "calendar").foregroundColor(Palette.accent)
                Text(model.usesChinese ? "定时任务" : "Scheduled tasks").fontWeight(.medium)
                Spacer()
                Text(count.formatted()).monospacedDigit()
                Image(systemName: "chevron.right").font(.caption2.weight(.semibold))
            }
            .font(.footnote).foregroundColor(Palette.ink)
            .padding(.horizontal, 12).frame(minHeight: 44)
            .contentShape(Rectangle())
            .background(RoundedRectangle(cornerRadius: Palette.smallRadius).fill(Palette.surface))
            .padding(.horizontal, 8)
        }
        .buttonStyle(.plain)
        .sheet(isPresented: $showing) { ScheduledTaskList().environmentObject(model) }
    }
}

private struct ScheduledTaskList: View {
    @EnvironmentObject private var model: AppModel
    @Environment(\.dismiss) private var dismiss
    @State private var filter = Filter.all
    @State private var selected: RemoteTask?

    private enum Filter: Hashable {
        case all, active, paused

        func includes(_ task: RemoteTask) -> Bool {
            switch self {
            case .all: return true
            case .active: return task.status == "scheduled" || task.isRunning
            case .paused: return task.isPaused
            }
        }
    }

    var body: some View {
        let shown = (model.transcript.automation?.tasks ?? []).filter { filter.includes($0) }
        NavigationView {
            ScrollView {
                VStack(spacing: 14) {
                    Picker(model.usesChinese ? "筛选任务" : "Filter tasks", selection: $filter) {
                        Text(model.usesChinese ? "全部" : "All").tag(Filter.all)
                        Text(model.usesChinese ? "运行中" : "Active").tag(Filter.active)
                        Text(model.usesChinese ? "已暂停" : "Paused").tag(Filter.paused)
                    }.pickerStyle(.segmented)
                    if shown.isEmpty {
                        Text(model.usesChinese ? "这个筛选下暂时没有任务。" : "No tasks match this filter.")
                            .foregroundColor(Palette.muted).padding(16)
                    } else {
                        VStack(spacing: 0) {
                            ForEach(shown) { task in
                                if task.id != shown.first?.id { Divider().padding(.leading, 80) }
                                Button { selected = task } label: {
                                    TaskCard(task: task)
                                }.buttonStyle(.plain)
                            }
                        }.background(RoundedRectangle(cornerRadius: 18).fill(Palette.surface))
                    }
                }.frame(maxWidth: 680).padding(16).frame(maxWidth: .infinity)
            }
            .background(Palette.background)
            .background(
                NavigationLink(isActive: Binding(
                    get: { selected != nil },
                    set: { if !$0 { selected = nil } }
                )) {
                    if let selected { ScheduledTaskDetails(original: selected) }
                } label: {
                    EmptyView()
                }.accessibilityHidden(true)
            )
            .navigationTitle(model.usesChinese ? "定时任务" : "Scheduled tasks")
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button(model.usesChinese ? "关闭" : "Close") { dismiss() }
                }
            }
        }.navigationViewStyle(.stack)
    }
}

private extension RemoteTask {
    func displayTitle(chinese: Bool) -> String {
        let trimmed = instruction.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.split(whereSeparator: \.isNewline).first.map { String($0) } ?? (chinese ? "定时任务" : "Scheduled task")
    }

    func displayTime(chinese: Bool) -> String {
        if scheduleType == "daily", !dailyTime.isEmpty { return dailyTime }
        if scheduleType == "once" {
            let formatter = ISO8601DateFormatter()
            formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
            let fractional = formatter.date(from: runAt)
            formatter.formatOptions = [.withInternetDateTime]
            if let date = fractional ?? formatter.date(from: runAt) {
                let display = DateFormatter()
                display.locale = Locale(identifier: chinese ? "zh_Hans" : "en_US")
                display.dateFormat = chinese ? "M月d日" : "MMM d"
                return display.string(from: date)
            }
        }
        guard intervalMinutes > 0 else { return "—" }
        return chinese ? "\(intervalMinutes) 分钟" : "\(intervalMinutes) min"
    }

    func displayStatus(chinese: Bool) -> String {
        if stopping { return chinese ? "停止中" : "Stopping" }
        switch status {
        case "running": return chinese ? "检查中" : "Checking"
        case "paused": return chinese ? "已暂停" : "Paused"
        case "complete": return chinese ? "已完成" : "Complete"
        case "cancelled": return chinese ? "已取消" : "Cancelled"
        default: return chinese ? "等待执行" : "Waiting"
        }
    }
}

private struct TaskCard: View {
    let task: RemoteTask
    @EnvironmentObject private var model: AppModel

    var body: some View {
        let chinese = model.usesChinese
        HStack(spacing: 12) {
            VStack(spacing: 2) {
                Text(task.displayTime(chinese: chinese)).font(.subheadline.weight(.semibold).monospacedDigit())
                Text(task.scheduleType == "daily" ? (chinese ? "每天" : "Daily")
                     : task.scheduleType == "once" ? (chinese ? "执行一次" : "One time")
                     : (chinese ? "固定间隔" : "Interval")).font(.caption2)
            }
            .fixedSize(horizontal: true, vertical: false)
            .padding(.horizontal, 8).padding(.vertical, 6).frame(minWidth: 62)
            .foregroundColor(Palette.accent)
            .background(RoundedRectangle(cornerRadius: 10).fill(Palette.accent.opacity(0.12)))
            VStack(alignment: .leading, spacing: 4) {
                Text(task.displayTitle(chinese: chinese)).font(.subheadline.weight(.semibold))
                    .foregroundColor(Palette.ink).lineLimit(2)
                Text(task.displayStatus(chinese: chinese)).font(.caption).foregroundColor(Palette.muted)
            }
            Spacer(minLength: 4)
            Image(systemName: "chevron.right").font(.caption2.weight(.semibold)).foregroundColor(Palette.muted)
        }
        .padding(12).frame(minHeight: 72).contentShape(Rectangle())
    }
}

private struct ScheduledTaskDetails: View {
    let original: RemoteTask
    @EnvironmentObject private var model: AppModel
    @State private var confirmingCancel = false
    @State private var calendarDraft: TaskCalendarDraft?

    private var task: RemoteTask {
        model.transcript.automation?.tasks.first(where: { $0.id == original.id }) ?? original
    }
    private var canControl: Bool {
        !task.stopping && model.canDrive && !model.commandBusy && !model.hasPendingDetailOperation
            && model.transcript.automation?.tasks.contains(where: { $0.id == task.id }) == true
    }

    private func date(_ at: Int64) -> String {
        Date(timeIntervalSince1970: Double(at) / 1000).formatted(date: .abbreviated, time: .shortened)
    }

    var body: some View {
        let chinese = model.usesChinese
        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                Text(task.displayStatus(chinese: chinese)).font(.caption.weight(.medium))
                    .foregroundColor(Palette.muted).padding(.horizontal, 10).padding(.vertical, 5)
                    .background(Capsule().fill(Palette.background))
                Text(task.displayTitle(chinese: chinese))
                    .font(.title2.weight(.semibold)).lineLimit(3).accessibilityAddTraits(.isHeader)
                HStack(spacing: 10) {
                    Text(task.displayTime(chinese: chinese)).font(.title2.weight(.semibold).monospacedDigit())
                        .fixedSize(horizontal: true, vertical: false)
                    Spacer(minLength: 0)
                    Text(task.scheduleLabel(chinese: chinese)).font(.caption).foregroundColor(Palette.muted)
                        .multilineTextAlignment(.trailing)
                }.padding(12).background(RoundedRectangle(cornerRadius: 14).fill(Palette.background))
                if model.transcript.automation?.tasks.contains(where: { $0.id == task.id }) == true,
                   let draft = TaskCalendarDraft(task: task) {
                    Button { calendarDraft = TaskCalendarDraft(task: task) } label: {
                        Label(draft.nextCheckOnly
                              ? (chinese ? "添加下次检查到日历" : "Add next check to calendar")
                              : (chinese ? "添加到手机日历" : "Add to calendar"), systemImage: "calendar.badge.plus")
                            .frame(maxWidth: .infinity, minHeight: 42)
                    }.buttonStyle(.bordered).tint(Palette.accent)
                }
                if task.canCancel {
                    HStack(spacing: 8) {
                        Button {
                            model.controlTask(task.id, pause: !task.isPaused)
                        } label: {
                            Text(task.isPaused ? (chinese ? "恢复任务" : "Resume task")
                                 : (chinese ? "暂停任务" : "Pause task"))
                                .frame(maxWidth: .infinity, minHeight: 40)
                        }.tint(Palette.accent)
                        Button(role: .destructive) { confirmingCancel = true } label: {
                            Text(chinese ? "取消任务" : "Cancel task").frame(maxWidth: .infinity, minHeight: 40)
                        }
                    }.buttonStyle(.bordered).disabled(!canControl)
                }
                Divider()
                DisclosureGroup(chinese ? "任务说明" : "Task instructions") {
                    Text(verbatim: task.instruction).textSelection(.enabled)
                        .frame(maxWidth: .infinity, alignment: .leading).padding(.top, 8)
                }
                Divider()
                DisclosureGroup(chinese ? "执行记录与限制" : "Run history and limits") {
                    VStack(alignment: .leading, spacing: 8) {
                        let notice = chinese ? task.noticeZh : task.notice
                        if !notice.isEmpty { Text(verbatim: notice).textSelection(.enabled) }
                        if task.maxRuns > 0 {
                            Text(chinese ? "\(task.runs)/\(task.maxRuns) 次检查 · \(task.repairs)/\(task.maxRepairs) 次恢复"
                                 : "\(task.runs)/\(task.maxRuns) checks · \(task.repairs)/\(task.maxRepairs) recoveries")
                        }
                        if task.nextRunAt > 0 { Text((chinese ? "下次检查：" : "Next check: ") + date(task.nextRunAt)) }
                        if task.expiresAt > 0 { Text((chinese ? "截止时间：" : "Deadline: ") + date(task.expiresAt)) }
                        if !task.lastResult.isEmpty { Text(verbatim: task.lastResult).textSelection(.enabled) }
                        ForEach(Array(task.history.reversed().enumerated()), id: \.offset) { _, entry in
                            Text(date(entry.at)).font(.caption).foregroundColor(Palette.muted)
                            Text(verbatim: entry.message).textSelection(.enabled)
                        }
                        if notice.isEmpty && task.maxRuns <= 0 && task.nextRunAt <= 0 && task.expiresAt <= 0
                            && task.lastResult.isEmpty && task.history.isEmpty {
                            Text(chinese ? "暂无执行记录。" : "No runs yet.")
                        }
                    }.frame(maxWidth: .infinity, alignment: .leading).padding(.top, 8)
                }
            }
            .font(.subheadline).foregroundColor(Palette.ink)
            .padding(18).frame(maxWidth: 680, alignment: .leading)
            .background(RoundedRectangle(cornerRadius: 18).fill(Palette.surface))
            .padding(16).frame(maxWidth: .infinity)
        }
        .background(Palette.background)
        .navigationTitle(chinese ? "任务详情" : "Task details")
        .navigationBarTitleDisplayMode(.inline)
        .alert(chinese ? "取消任务？" : "Cancel task?", isPresented: $confirmingCancel) {
            Button(chinese ? "返回" : "Back", role: .cancel) {}
            Button(chinese ? "取消任务" : "Cancel task", role: .destructive) {
                if canControl { model.controlTask(task.id, operation: "cancel") }
            }
        } message: {
            Text(chinese ? "取消后将停止定时检查，已生成的记录会保留。"
                 : "Scheduled checks will stop. Existing records are kept.")
        }
        .sheet(item: $calendarDraft) { draft in
            TaskCalendarEditor(draft: draft, chinese: chinese)
        }
    }
}

/// Messages composed while the desktop was busy, waiting their turn.
private struct QueueCard: View {
    let entries: [RemoteQueueEntry]
    @EnvironmentObject private var model: AppModel
    /// The entry whose failure text is being read, if any.
    @State private var reading: RemoteQueueEntry?
    @State private var editing: RemoteQueueEntry?

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 8) {
                Text(model.usesChinese ? "待发送 · \(entries.count)"
                     : "Queued · \(entries.count)")
                    .font(.caption)
                    .foregroundColor(Palette.muted)
                Spacer(minLength: 8)
                // A queue stops itself when a turn fails or the phone's access
                // changes; saying why and offering the way on is the whole
                // reason this bar is visible.
                if entries.contains(where: { $0.isPaused || $0.isFailed }) {
                    Button("继续队列") { model.resumeQueue() }
                        .font(.caption.weight(.medium))
                        .buttonStyle(.plain)
                        .foregroundColor(Palette.accent)
                        .disabled(!canChangeQueue)
                        .accessibilityLabel("继续队列")
                }
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 8)

            // Tall queues scroll inside the bar rather than pushing the
            // transcript off screen — the same shape Android caps at 200dp.
            ScrollView {
                VStack(alignment: .leading, spacing: 0) {
                    ForEach(Array(entries.enumerated()), id: \.element.id) { index, entry in
                        row(index: index, entry: entry)
                    }
                }
            }
            .frame(maxHeight: 200)
        }
        .background(RoundedRectangle(cornerRadius: Palette.smallRadius, style: .continuous)
            .fill(Palette.surface))
        .padding(.horizontal, 8)
        .alert(item: $reading) { entry in
            Alert(title: Text("队列已暂停"),
                  message: Text(entry.error),
                  dismissButton: .default(Text("知道了")))
        }
        .sheet(item: $editing, onDismiss: { model.cancelQueueEdit() }) { entry in
            QueueEditor(entry: entry)
        }
    }

    private func row(index: Int, entry: RemoteQueueEntry) -> some View {
        HStack(spacing: 8) {
            VStack(alignment: .leading, spacing: 2) {
                VStack(alignment: .leading, spacing: 2) {
                    Text("\(index + 1). \(entry.text)")
                        .font(.subheadline)
                        .foregroundColor(Palette.ink)
                        .lineLimit(2)
                    Text(detail(entry))
                        .font(.caption2)
                        .foregroundColor(entry.isFailed ? .red : Palette.muted)
                }
                .contentShape(Rectangle())
                .onTapGesture { if !entry.error.isEmpty { reading = entry } }
                HStack(spacing: 16) {
                    Button { model.beginEditQueued(entry) { editing = entry } } label: {
                        Text(model.usesChinese ? "重新编辑" : "Edit").frame(minHeight: 44)
                    }
                        .disabled(!canChangeQueue || entry.isStarting || entry.isEditing)
                    Button { model.steerQueued(entry) } label: {
                        Text(model.usesChinese ? "插队" : "Send now").frame(minHeight: 44)
                    }
                        .disabled(!canChangeQueue || entry.isStarting || entry.isEditing || !model.canSteerQueued)
                        .accessibilityLabel(model.usesChinese ? "插队到当前回复" : "Send as an instruction to the current reply")
                }
                .font(.caption.weight(.medium))
                .buttonStyle(.plain)
                .foregroundColor(Palette.accent)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            Button {
                model.removeQueued(entry.id)
            } label: {
                Image(systemName: "xmark.circle.fill")
                    .font(.system(size: Palette.textRow))
                    .foregroundColor(Palette.muted)
                    .frame(width: 48, height: 48)
            }
            .buttonStyle(.plain)
            // A message already being handed to the engine cannot be pulled
            // back; the desktop refuses it, so the button does not pretend.
            .disabled(!canChangeQueue || entry.isStarting || entry.isEditing)
            .accessibilityLabel(model.usesChinese
                ? "移出队列：\(entry.text)" : "Remove from queue: \(entry.text)")
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 6)
    }

    private var canChangeQueue: Bool {
        model.canDrive && !model.commandBusy && !model.hasPendingDetailOperation
    }

    private func detail(_ entry: RemoteQueueEntry) -> String {
        var text: String
        if entry.isStarting {
            text = model.usesChinese ? "正在发送" : "Sending"
        } else if entry.isEditing {
            text = entry.editingBy == "desktop"
                ? (model.usesChinese ? "电脑上正在编辑" : "Editing on computer")
                : (model.usesChinese ? "手机上正在编辑" : "Editing on phone")
        } else if entry.isFailed {
            text = model.usesChinese ? "发送失败 · 请检查后继续"
                 : "Failed · review before resuming"
        } else if entry.isPaused {
            text = model.usesChinese ? "已暂停" : "Paused"
        } else {
            text = model.usesChinese ? "等待当前任务结束"
                 : "Waiting for the current task to finish"
        }
        if entry.attachmentCount > 0 {
            text += model.usesChinese ? " · 附件 \(entry.attachmentCount)"
                  : " · \(entry.attachmentCount) attachments"
        }
        let source = entry.source == "desktop"
            ? (model.usesChinese ? "电脑" : "Computer") : (model.usesChinese ? "手机" : "Mobile")
        return source + " · " + text
    }
}

private struct QueueEditor: View {
    let entry: RemoteQueueEntry
    @EnvironmentObject private var model: AppModel
    @Environment(\.dismiss) private var dismiss
    @State private var prompt: String

    init(entry: RemoteQueueEntry) {
        self.entry = entry
        _prompt = State(initialValue: entry.text)
    }

    var body: some View {
        NavigationView {
            VStack(alignment: .leading, spacing: 12) {
                Text(model.usesChinese ? "保存后保留消息原来的设备归属、排队位置和附件。"
                     : "Saving keeps this message's source, queue position and attachments.")
                    .font(.caption)
                    .foregroundColor(Palette.muted)
                TextEditor(text: $prompt)
                    .font(.body)
                    .accessibilityLabel(model.usesChinese ? "排队消息" : "Queued message")
            }
            .padding()
            .navigationTitle(model.usesChinese ? "重新编辑" : "Edit queued message")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(model.usesChinese ? "取消" : "Cancel") { dismiss() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button(model.usesChinese ? "保存" : "Save") {
                        model.editQueued(entry, prompt: prompt) {
                            dismiss()
                        }
                    }
                    .disabled(!model.canDrive || model.commandBusy || model.hasPendingDetailOperation
                        || ComposerText.androidTrim(prompt).isEmpty || prompt.utf16.count > 16_000)
                }
            }
        }
    }
}
