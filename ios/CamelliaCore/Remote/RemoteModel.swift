import Foundation

/// The shapes the desktop gateway sends back.
///
/// Ported from the Android client, field for field. These are read with
/// `JSONObject` rather than `Codable` so that a desktop which adds a field, or
/// sends one as a string instead of a number, does not turn an entire snapshot
/// into a decode failure — see `JSONObject` for why that matters here.
///
/// One naming note: `updatedAt` and friends are epoch milliseconds on the wire
/// and are kept as `Int64` rather than being converted to `Date`. The transcript
/// compares them against each other far more often than it shows them, and
/// comparing integers is what the Android code does.

// MARK: - Enumerations

/// What a paired device is allowed to do.
public enum RemotePermission: String, Sendable {
    case control
    case read

    public var canDrive: Bool { self == .control }
}

/// Gateway capabilities. Presence gates UI rather than gating requests: the
/// desktop is the authority and refuses what it does not support.
public struct RemoteCapabilities: OptionSet, Sendable {
    public let rawValue: Int

    public init(rawValue: Int) { self.rawValue = rawValue }

    public static let create = Self(rawValue: 1 << 0)
    public static let createWorkspace = Self(rawValue: 1 << 1)
    public static let move = Self(rawValue: 1 << 2)
    public static let archive = Self(rawValue: 1 << 3)
    public static let conversationActions = Self(rawValue: 1 << 4)
    public static let image = Self(rawValue: 1 << 5)
    public static let multiImage = Self(rawValue: 1 << 6)
    public static let attachments = Self(rawValue: 1 << 7)
    public static let expandedAttachments = Self(rawValue: 1 << 8)
    public static let fork = Self(rawValue: 1 << 9)
    public static let commandReceipts = Self(rawValue: 1 << 10)
    public static let incrementalSnapshots = Self(rawValue: 1 << 11)
    public static let stopStart = Self(rawValue: 1 << 12)
    public static let listQuery = Self(rawValue: 1 << 13)
    public static let codexResetCredits = Self(rawValue: 1 << 14)
    public static let stopBackgroundWork = Self(rawValue: 1 << 15)
    public static let liveDeltas = Self(rawValue: 1 << 16)
    public static let conversationAttachments = Self(rawValue: 1 << 17)
    public static let historyResume = Self(rawValue: 1 << 18)

    /// These actions additionally require `permission == "control"`.
    /// The gateway further restricts reset credits to full-device control.
    public static let needsControl: Self = [.create, .createWorkspace, .move, .archive, .conversationActions, .fork, .codexResetCredits, .stopBackgroundWork]

    public init(_ names: [String]) {
        var value = Self()
        for name in names {
            switch name {
            case "create": value.insert(.create)
            case "fork": value.insert(.fork)
            case "command-receipts": value.insert(.commandReceipts)
            case "incremental-snapshots": value.insert(.incrementalSnapshots)
            case "live-deltas": value.insert(.liveDeltas)
            case "history-resume": value.insert(.historyResume)
            case "stop-start": value.insert(.stopStart)
            case "list-query": value.insert(.listQuery)
            case "codex-reset-credits": value.insert(.codexResetCredits)
            case "stop-background-work": value.insert(.stopBackgroundWork)
            case "create-workspace": value.insert(.createWorkspace)
            case "move": value.insert(.move)
            case "archive": value.insert(.archive)
            case "conversation-actions": value.insert(.conversationActions)
            case "image": value.insert(.image)
            case "multi-image": value.insert(.multiImage)
            case "attachments": value.insert(.attachments)
            case "expanded-attachments": value.insert(.expandedAttachments)
            case "conversation-attachments": value.insert(.conversationAttachments)
            default: break
            }
        }
        self = value
    }

    /// Whether the capability is usable, given the device's permission.
    public func allows(_ capability: Self, permission: RemotePermission) -> Bool {
        guard contains(capability) else { return false }
        if capability.isSubset(of: Self.needsControl) { return permission.canDrive }
        return true
    }
}

/// What this device is allowed to do on one computer.
///
/// The desktop is still the authority and refuses what it does not support;
/// this only decides what is worth offering. Kept as one value rather than a
/// dozen booleans because the two inputs always travel together and a screen
/// that reads one without the other is what makes a button appear and then fail.
public struct RemoteAccess: Sendable {
    public let permission: RemotePermission
    public let capabilities: RemoteCapabilities

    public init(permission: RemotePermission, capabilities: RemoteCapabilities) {
        self.permission = permission
        self.capabilities = capabilities
    }

    public init(_ json: JSONObject) {
        permission = RemotePermission(rawValue: json.text("permission")) ?? .read
        capabilities = RemoteCapabilities(json.strings("capabilities"))
    }

    /// Nothing beyond reading: what a device is given before it is trusted.
    public static let readOnly = RemoteAccess(permission: .read, capabilities: [])

    public var canDrive: Bool { permission.canDrive }
    public var canCreate: Bool { capabilities.allows(.create, permission: permission) }
    public var canCreateWorkspace: Bool { capabilities.allows(.createWorkspace, permission: permission) }
    public var canMove: Bool { capabilities.allows(.move, permission: permission) }
    public var canArchive: Bool { capabilities.allows(.archive, permission: permission) }
    public var canManageConversations: Bool { capabilities.allows(.conversationActions, permission: permission) }

    /// Attachments are not gated on control: Android offers them on a read-only
    /// pairing too, and the desktop is what refuses an unaccepted upload.
    public var canAttachImages: Bool { capabilities.contains(.image) }
    public var canAttachFiles: Bool { capabilities.contains(.attachments) || capabilities.contains(.expandedAttachments) }

    /// Whether the desktop advertises the expanded attachment limits, which is
    /// what decides between twenty attachments and the legacy nine.
    public var usesExpandedAttachments: Bool { capabilities.contains(.expandedAttachments) }
    /// Whether more than one image may travel in one message.
    public var allowsMultipleImages: Bool { capabilities.contains(.multiImage) }

    /// How many attachments one message may carry on this computer.
    ///
    /// The three-tier count lives in `AttachmentRules` so the phone and the
    /// desktop agree; this only feeds it the two facts it needs.
    public var attachmentCount: Int {
        AttachmentRules.remoteCount(expanded: usesExpandedAttachments,
                                    files: canAttachFiles,
                                    multiImage: allowsMultipleImages)
    }

    /// Whether the composer should offer an attach button at all.
    public var canAttach: Bool { canAttachImages || canAttachFiles }

    /// How many images one message may carry.
    public var imageLimit: Int { capabilities.contains(.multiImage) ? 8 : 1 }
}

/// Agents the desktop can drive. The list arrives over the wire; these are the
/// ones the client knows how to label.
public enum RemoteEngine: String, Sendable, CaseIterable {
    case codex
    case claude
    case kimi
    case dsh
    case antigravity
    case grok

    /// Used when the desktop advertises nothing.
    public static let fallback: [RemoteEngine] = [.codex, .claude, .kimi, .dsh, .antigravity]

    public var label: String {
        self == .grok ? "Grok Build" : rawValue.uppercased()
    }

    /// The engines to offer for a new conversation.
    ///
    /// `advertised` is the desktop's own list, or nil when it said nothing at
    /// all. A desktop that says nothing keeps the five engines Android has
    /// always offered (`fallback`); one that does advertise is taken at its word
    /// — filtered to the names this client can label, in the desktop's order,
    /// without repeats. This is Android's `RemoteEngines.available`, including
    /// the difference between "said nothing" (nil) and "advertised nothing"
    /// (an empty list, which offers no engine at all).
    public static func available(advertised: [String]?) -> [RemoteEngine] {
        guard let advertised else { return fallback }
        var result: [RemoteEngine] = []
        for name in advertised {
            guard let engine = RemoteEngine(rawValue: name), !result.contains(engine) else { continue }
            result.append(engine)
        }
        return result
    }
}

// MARK: - Status

public struct RemoteStatus: Sendable {
    public let permission: RemotePermission
    public let capabilities: [String]
    /// The engines the desktop advertises, or nil when it said nothing — the
    /// same nil-vs-empty distinction `RemoteListPage` keeps.
    public let engines: [String]?
    public let instanceId: String
    public let includeUnassigned: Bool
    public let workspaces: [RemoteWorkspace]
    public let computerName: String

    public init(_ json: JSONObject) {
        permission = RemotePermission(rawValue: json.text("permission")) ?? .read
        capabilities = json.strings("capabilities")
        engines = json.has("engines") ? json.strings("engines") : nil
        instanceId = json.text("instanceId")
        includeUnassigned = json.bool("includeUnassigned")
        workspaces = json.objects("workspaces").map(RemoteWorkspace.init)
        computerName = json.text("computerName")
    }

    /// The engines to offer when creating a conversation on this computer.
    public var availableEngines: [RemoteEngine] { RemoteEngine.available(advertised: engines) }

    /// What this device may do here, assembled from the two fields the desktop
    /// always sends together.
    public var access: RemoteAccess {
        RemoteAccess(permission: permission, capabilities: RemoteCapabilities(capabilities))
    }

    /// Protocol 1 is the only one this client speaks. Android refuses anything
    /// else with "Unsupported protocol", and so does this.
    public static func protocolVersion(of json: JSONObject) -> Int {
        json.int("protocol", fallback: 1)
    }
}

public struct RemoteWorkspace: Sendable, Identifiable, Hashable {
    public let id: String
    public let name: String

    public init(_ json: JSONObject) {
        id = json.text("id")
        name = json.text("name")
    }

    public init(id: String, name: String) {
        self.id = id
        self.name = name
    }

    /// The shape it was read from, so the list cache can write a workspace out
    /// and read it back through `init(_:)`.
    public var json: [String: Any] { ["id": id, "name": name] }
}

// MARK: - Conversations

/// Whether a conversation is doing something right now.
public enum ConversationActivity: String, Sendable {
    case running
    case permission
    case question
    case failed

    public static func of(_ json: JSONObject) -> ConversationActivity? {
        guard let text = json.string("activity") else { return nil }
        return ConversationActivity(rawValue: text)
    }
}

/// One long-running task the desktop keeps going after its reply has finished.
public struct RemoteBackgroundTask: Sendable, Hashable, Identifiable {
    public let id: String
    public let description: String
    public let kind: String
    public let status: String
    public let engine: String
    public let runId: Int64
    public let canStop: Bool

    public init(_ json: JSONObject) {
        id = json.text("id")
        description = json.text("description")
        kind = json.text("kind")
        status = json.text("status")
        engine = json.text("engine")
        runId = json.long("runId")
        canStop = json.bool("canStop")
    }

    public init(id: String, description: String, kind: String = "", status: String = "", engine: String = "", runId: Int64 = 0, canStop: Bool = false) {
        self.id = id
        self.description = description
        self.kind = kind
        self.status = status
        self.engine = engine
        self.runId = runId
        self.canStop = canStop
    }

    /// The shape it was read from, so the list cache keeps the note it draws.
    public var json: [String: Any] {
        ["id": id, "description": description, "kind": kind, "status": status,
         "engine": engine, "runId": runId, "canStop": canStop]
    }

    public var stopTarget: [String: Any]? {
        guard canStop, !id.isEmpty, runId > 0,
              ["claude", "codex", "dsh", "kimi", "antigravity", "grok"].contains(engine) else { return nil }
        return ["id": id, "engine": engine, "runId": runId]
    }
}

/// Background work the desktop is still running for a conversation.
///
/// The desktop sends this beside `activity`, not inside it: the reply and the
/// work behind it end at different times, and a row that only knew `activity`
/// would read as idle while Kimi was still running an experiment.
public struct RemoteBackgroundWork: Sendable, Hashable {
    public let engine: String
    public let tasks: [RemoteBackgroundTask]

    public init(engine: String, tasks: [RemoteBackgroundTask]) {
        self.engine = engine
        self.tasks = tasks
    }

    /// Nil when the payload carries no usable task, so an empty object never
    /// draws a note or changes a row's signature.
    public init?(_ json: JSONObject) {
        let tasks = json.objects("tasks").map(RemoteBackgroundTask.init).filter { !$0.id.isEmpty }
        guard !tasks.isEmpty else { return nil }
        engine = json.text("engine")
        self.tasks = tasks
    }

    /// Part of the row's prefetch signature: a task finishing changes what the
    /// phone would draw even when `seq` and `updatedAt` have not moved.
    public var signature: String {
        tasks.map { "\($0.engine):\($0.runId):\($0.id):\($0.status):\($0.canStop):\($0.description)" }.joined(separator: ",")
    }

    public var stopTargets: [[String: Any]] { tasks.compactMap(\.stopTarget) }
    public var statusUnknown: Bool { tasks.contains { $0.status == "unknown" } }

    public var json: [String: Any] {
        ["engine": engine, "tasks": tasks.map(\.json)]
    }

    /// The localized dock summary, with original task descriptions in the details view.
    public func note(chinese: Bool, includeDetails: Bool = false) -> String {
        guard !tasks.isEmpty else { return "" }
        let summary: String
        if statusUnknown {
            summary = chinese ? "后台状态未知 · 重试中" : "Background status unknown · retrying"
        } else if chinese {
            summary = "\(tasks.count) 个后台任务运行中"
        } else {
            summary = tasks.count == 1 ? "1 background task running" : "\(tasks.count) background tasks running"
        }
        guard includeDetails else { return summary }
        let descriptions = tasks.map { $0.description.isEmpty ? $0.id : $0.description }
        return ([summary] + descriptions).joined(separator: "\n\n")
    }
}

public struct RemoteConversation: Sendable, Identifiable, Hashable {
    public let id: String
    public let title: String
    /// Session-level version. `send` and `archive` echo it back so the desktop
    /// can reject a stale client.
    public let seq: Int64
    public let activity: ConversationActivity?
    /// Work still running after the reply. A live activity keeps the row's one
    /// state slot, as it does on the desktop; this is what the row falls back to.
    public let backgroundWork: RemoteBackgroundWork?
    /// A host that predates the per-task list still reports a count and an
    /// unknown flag. Keep both so the row can say the same thing as Android.
    public let backgroundTaskCount: Int
    public let backgroundUnknown: Bool
    public let pinned: Bool
    public let workspaceId: String?
    /// Nil when the row omitted it; an explicit empty name must not be
    /// replaced with a later row's name or a stale workspace-list name.
    public let workspaceName: String?
    public let lastReplyAt: Int64
    public let replyReadAt: Int64
    public let updatedAt: Int64
    /// The host's latest terminal failure. Kept even when `activity` is idle
    /// so a subscription or provider error is not mistaken for an unread reply.
    public let status: JSONObject?

    public init(_ json: JSONObject) {
        id = json.text("id")
        title = json.text("title")
        seq = json.long("seq")
        // Older hosts send the failure only in `status`; newer hosts also put
        // it in `activity` so every client's one-line state agrees.
        let status = json.object("status")
        activity = ConversationActivity.of(json)
            ?? (status?.long("version") == 1 && status?.text("state") == "failed" ? .failed : nil)
        backgroundWork = json.object("backgroundWork").flatMap(RemoteBackgroundWork.init)
        backgroundTaskCount = json.int("backgroundTaskCount")
        backgroundUnknown = json.bool("backgroundUnknown")
        pinned = json.bool("pinned")
        workspaceId = json.string("workspaceId")
        workspaceName = json.isNull("workspaceName") ? nil : json.text("workspaceName")
        lastReplyAt = json.long("lastReplyAt")
        replyReadAt = json.long("replyReadAt")
        updatedAt = json.long("updatedAt")
        self.status = status
    }

    public static func == (lhs: RemoteConversation, rhs: RemoteConversation) -> Bool {
        lhs.id == rhs.id && lhs.title == rhs.title && lhs.seq == rhs.seq && lhs.activity == rhs.activity
            && lhs.backgroundWork == rhs.backgroundWork && lhs.backgroundTaskCount == rhs.backgroundTaskCount
            && lhs.backgroundUnknown == rhs.backgroundUnknown && lhs.pinned == rhs.pinned
            && lhs.workspaceId == rhs.workspaceId && lhs.workspaceName == rhs.workspaceName
            && lhs.lastReplyAt == rhs.lastReplyAt && lhs.replyReadAt == rhs.replyReadAt
            && lhs.updatedAt == rhs.updatedAt && lhs.status == rhs.status
    }

    public func hash(into hasher: inout Hasher) {
        hasher.combine(id); hasher.combine(title); hasher.combine(seq); hasher.combine(activity)
        hasher.combine(backgroundWork); hasher.combine(backgroundTaskCount); hasher.combine(backgroundUnknown)
        hasher.combine(pinned); hasher.combine(workspaceId); hasher.combine(workspaceName)
        hasher.combine(lastReplyAt); hasher.combine(replyReadAt); hasher.combine(updatedAt)
        // JSONObject implements equality but not Hashable; equal status payloads
        // share these fields, so folding them keeps the hash contract.
        hasher.combine(status?.long("version"))
        hasher.combine(status?.text("state"))
        hasher.combine(status?.text("error"))
    }

    public var isIdle: Bool { activity == nil }
    public var backgroundCount: Int { backgroundWork?.tasks.count ?? max(0, backgroundTaskCount) }
    public var backgroundStatusUnknown: Bool { backgroundWork?.statusUnknown == true || backgroundUnknown }
    public var isFailed: Bool { status?.long("version") == 1 && status?.text("state") == "failed"
        && ![.running, .permission, .question].contains(activity) }
    public var failureReason: String { status?.text("error") ?? "" }

    /// A version signature for the prefetch cache.
    ///
    /// Background work is part of it because a task finishing changes what the
    /// row draws without moving `seq` or `updatedAt`.
    public var signature: String {
        let state = status.map { "\($0.text("state")):\($0.text("error"))" } ?? ""
        return "\(seq):\(updatedAt):\(activity?.rawValue ?? ""):\(backgroundWork?.signature ?? ""):\(state):\(backgroundTaskCount):\(backgroundUnknown)"
    }

    /// The dock's one-line note for work that outlived its reply, or nil when
    /// a reply is live and already owns that line.
    public func backgroundNote(chinese: Bool, replying: Bool, includeDetails: Bool = false) -> String? {
        guard !replying, activity == nil, let backgroundWork else { return nil }
        return backgroundWork.note(chinese: chinese, includeDetails: includeDetails)
    }

    /// The shape it was read from, so the list cache can store a row and read
    /// it back through `init(_:)`.
    ///
    /// Only the fields this client models. A desktop that sends more than the
    /// phone understands loses nothing the phone could have drawn, and an
    /// absent `workspaceId` stays absent rather than becoming an empty string
    /// that would put the row in the wrong group.
    public var json: [String: Any] {
        var value: [String: Any] = [
            "id": id,
            "title": title,
            "seq": seq,
            "pinned": pinned,
            "lastReplyAt": lastReplyAt,
            "replyReadAt": replyReadAt,
            "updatedAt": updatedAt,
        ]
        if let activity { value["activity"] = activity.rawValue }
        if let status { value["status"] = status }
        if let backgroundWork { value["backgroundWork"] = backgroundWork.json }
        if backgroundTaskCount > 0 { value["backgroundTaskCount"] = backgroundTaskCount }
        if backgroundUnknown { value["backgroundUnknown"] = true }
        if let workspaceId { value["workspaceId"] = workspaceId }
        if let workspaceName { value["workspaceName"] = workspaceName }
        return value
    }
}

// MARK: - Messages

public enum MessageRole: String, Sendable {
    case user
    case assistant
    case tool

    /// Anything else is rendered as a note rather than a bubble.
    case note

    public init(_ text: String) {
        self = Self(rawValue: text) ?? .note
    }
}

/// One step of an assistant turn: a tool call or its reasoning.
public struct RemoteProcessEntry: Sendable, Identifiable, Hashable {
    public let id: String
    public let type: String
    public let title: String
    public let status: String
    public let input: String
    public let text: String
    public let truncated: Bool

    public init(_ json: JSONObject) {
        // The desktop's process entries carry no identity of their own, but the
        // UI needs a stable one to animate updates instead of rebuilding rows.
        // Type plus title is what the Android client keys on in practice.
        let kind = json.text("type")
        let heading = json.text("title")
        id = "\(kind):\(heading)"
        type = kind
        title = heading
        status = json.text("status")
        input = json.text("input")
        text = json.text("text")
        truncated = json.bool("truncated")
    }

    public init(type: String, title: String, status: String, input: String = "", text: String = "", truncated: Bool = false) {
        self.type = type
        self.title = title
        self.status = status
        self.input = input
        self.text = text
        self.truncated = truncated
        id = "\(type):\(title)"
    }

    public var isThinking: Bool { type == "thinking" }
}

public struct RemoteAttachmentFile: Sendable, Hashable, Identifiable {
    public let name: String
    public let isImage: Bool
    public let size: Int64?

    public init(_ json: JSONObject) {
        name = json.text("name")
        isImage = json.bool("isImage")
        size = json.long("size") > 0 ? json.long("size") : nil
    }

    public init(name: String, isImage: Bool, size: Int64? = nil) {
        self.name = name
        self.isImage = isImage
        self.size = size
    }

    public var id: String { "\(name):\(size ?? -1):\(isImage)" }
}

public struct RemoteMessage: Sendable, Identifiable, Hashable {
    /// `seq` is the primary key, not `id`: the desktop re-emits an edited
    /// message under a higher seq rather than editing it in place, so a
    /// transcript keyed on anything else would show both copies.
    public let seq: Int64
    public let role: MessageRole
    public let text: String
    public let textTruncated: Bool
    public let at: Int64
    /// The user row that opened this assistant turn. Reply-level forks use it
    /// together with `seq` so the desktop can cut at one completed turn
    /// instead of copying to the conversation's newest message.
    public let userSeq: Int64?
    public let process: [RemoteProcessEntry]
    public let turnDetails: TurnDetails?
    public let attachedFiles: [RemoteAttachmentFile]
    public let visualizations: [RemoteVisualization]

    public init(_ json: JSONObject) {
        seq = json.long("seq")
        role = MessageRole(json.text("role"))
        text = json.text("text")
        textTruncated = json.bool("textTruncated")
        at = json.long("at")
        let request = json.long("userSeq")
        userSeq = request > 0 ? request : nil
        process = json.objects("process").map(RemoteProcessEntry.init)
        turnDetails = json.object("turnDetails").map(TurnDetails.init)
        attachedFiles = json.objects("attachedFiles").map(RemoteAttachmentFile.init)
        visualizations = RemoteVisualization.latest(json.objects("visualizations").compactMap(RemoteVisualization.init))
    }

    public init(seq: Int64, role: MessageRole, text: String, at: Int64, userSeq: Int64? = nil, process: [RemoteProcessEntry] = [],
                truncated: Bool = false, turnDetails: TurnDetails? = nil, attachedFiles: [RemoteAttachmentFile] = [],
                visualizations: [RemoteVisualization] = []) {
        self.seq = seq
        self.role = role
        self.text = text
        self.at = at
        self.userSeq = userSeq
        self.process = process
        self.turnDetails = turnDetails
        self.attachedFiles = attachedFiles
        self.visualizations = visualizations
        textTruncated = truncated
    }

    public var id: Int64 { seq }
}

// MARK: - Live reply

public struct RemoteApproval: Sendable, Identifiable, Hashable {
    public let requestId: String
    /// Guards against replaying an approval against a different run.
    public let fingerprint: String
    public let toolName: String
    public let details: String
    /// False for questions and over-long prompts: the phone shows them but
    /// cannot answer them, so the user has to go back to the desktop.
    public let actionable: Bool

    public init(_ json: JSONObject) {
        requestId = json.text("requestId")
        fingerprint = json.text("fingerprint")
        toolName = json.text("toolName")
        details = json.text("details")
        actionable = json.bool("actionable")
    }

    public var id: String { requestId }

    /// The `approve` payload the desktop expects.
    ///
    /// `allow` is a required boolean on the wire, and the desktop refuses the
    /// whole command before it even looks for the request when it is missing or
    /// not a boolean (`src/main/remote/commands.js`: "Approval changed or needs
    /// desktop input"). Building the payload here rather than in the screen
    /// keeps that rule where the protocol checks can reach it, because the
    /// failure it used to cause — a phone that could not approve anything, and
    /// was told the approval had moved — looked exactly like a stale
    /// fingerprint and gave no hint that a field was simply absent.
    public func answer(instanceId: String, runId: Int64, allow: Bool) -> [String: Any] {
        ["instanceId": instanceId,
         "runId": runId,
         "approvalId": requestId,
         "fingerprint": fingerprint,
         "allow": allow]
    }
}

public struct RemoteLive: Sendable {
    /// Identifies the run that `stop` and `approve` target.
    public let runId: Int64
    public let text: String
    public let textTruncated: Bool
    public let startedAt: Int64
    public let userSeq: Int64
    public let process: [RemoteProcessEntry]
    public let pendingApprovals: Int
    public let approvals: [RemoteApproval]

    public init(_ json: JSONObject) {
        runId = json.long("runId")
        text = json.text("text")
        textTruncated = json.bool("textTruncated")
        startedAt = json.long("startedAt")
        userSeq = json.long("userSeq")
        process = json.objects("process").map(RemoteProcessEntry.init)
        pendingApprovals = json.int("pendingApprovals")
        approvals = json.objects("approvals").map(RemoteApproval.init)
    }

    /// Android shows every request, including questions and oversized prompts,
    /// to a control device. A read-only device sees no individual requests.
    public func visibleApprovals(canControl: Bool) -> [RemoteApproval] {
        canControl ? approvals : []
    }

    /// Read-only devices get one generic notice for pending requests; control
    /// devices see the request details and any desktop-only explanations.
    public func showsDesktopApprovalNotice(canControl: Bool) -> Bool {
        !canControl && pendingApprovals > 0
    }
}

// MARK: - Settings

public struct RemoteModelChoice: Sendable, Identifiable, Hashable {
    public let id: String
    public let name: String
    public let connection: String
    public let thinking: [String]

    public init(_ json: JSONObject, connection fallback: String = "api") {
        id = json.text("id")
        name = json.text("name", fallback: id)
        connection = json.text("connection", fallback: fallback)
        thinking = json.strings("thinking")
    }

    public init(id: String, name: String, connection: String, thinking: [String] = []) {
        self.id = id
        self.name = name
        self.connection = connection
        self.thinking = thinking
    }

    public var isSubscription: Bool { connection == "subscription" }
}

public struct RemoteQuickSwitch: Sendable, Equatable {
    public let model: String
    public let thinking: String
    public let available: Bool

    public init(_ json: JSONObject) {
        model = json.text("model")
        thinking = json.text("thinking")
        available = json.bool("available")
    }
}

public struct RemoteSettings: Sendable, Equatable {
    public let engine: String
    /// Optimistic-lock token; `configure` echoes it back as `expectedSettings`.
    public let version: String
    public let editable: Bool
    public let modelEditable: Bool
    public let hasModelChoice: Bool
    public let appliesNextTurn: Bool
    public let connection: String
    public let model: String
    /// The display name the desktop's picker uses for `model` (`K3.1 Pro`),
    /// falling back to the id when an older desktop does not send one.
    public let modelName: String
    /// Empty means "whatever the engine defaults to".
    public let thinking: String
    public let permissionMode: String
    public let supportsFast: Bool
    public let fastMode: Bool
    public let quickSwitch: RemoteQuickSwitch?
    public let models: [RemoteModelChoice]

    public init(_ json: JSONObject) {
        engine = json.text("engine")
        version = json.text("version")
        editable = json.bool("editable")
        modelEditable = json.bool("modelEditable", fallback: editable)
        hasModelChoice = json.has("modelEditable")
        appliesNextTurn = json.bool("appliesNextTurn")
        let selectedConnection = json.text("connection", fallback: "api")
        connection = selectedConnection
        let selectedModel = json.text("model")
        model = selectedModel
        modelName = json.text("modelName", fallback: selectedModel)
        thinking = json.text("thinking")
        permissionMode = json.text("permissionMode")
        supportsFast = json.bool("supportsFast")
        fastMode = json.bool("fastMode")
        quickSwitch = json.object("quickSwitch").map(RemoteQuickSwitch.init)
        models = json.objects("models").map { RemoteModelChoice($0, connection: selectedConnection) }
    }

    public static let empty = RemoteSettings(JSONObject())

    public var permissionModes: [String] { ["ask", "auto", "full"] }

    public var selectedModel: RemoteModelChoice? {
        models.first { $0.id == model && $0.connection == connection }
    }

    /// New desktops require connection and model together: the same id may
    /// exist in both the account and shared API groups. Keep legacy payloads
    /// model-only for desktops predating that protocol field.
    public func modelChanges(for choice: RemoteModelChoice) -> [String: String] {
        hasModelChoice ? ["model": choice.id, "connection": choice.connection] : ["model": choice.id]
    }
}

// MARK: - Automation

public struct RemoteGoal: Sendable, Identifiable, Equatable {
    public let id: String
    public let objective: String
    public let phase: String
    public let armed: Bool
    public let completedAt: Int64
    public let roundsStarted: Int
    public let verificationStatus: String
    public let verificationReason: String
    public let verificationDetail: String
    public let blockedReason: String

    public init(_ json: JSONObject) {
        id = json.text("id")
        objective = json.text("objective")
        phase = json.text("phase")
        armed = json.bool("armed")
        completedAt = json.long("completedAt")
        roundsStarted = json.int("roundsStarted")
        let verification = json.object("verification")
        verificationStatus = verification?.text("status") ?? ""
        verificationReason = verification?.text("reason") ?? ""
        verificationDetail = verification?.text("detail") ?? ""
        blockedReason = json.object("blockedReason")?.text("message") ?? ""
    }

    public var isComplete: Bool { phase == "complete" }
    public var isBlocked: Bool { phase == "blocked" }
    /// Whether the desktop is actively working towards it. Armed and active
    /// together, because an unarmed active goal is one a person paused.
    public var isRunning: Bool { phase == "active" && armed }
    /// The claim failed a conclusive check; automatic work then stopped.
    public var verificationRejected: Bool { verificationStatus == "rejected" }
    /// A checker could not produce a trustworthy verdict.
    public var verificationInconclusive: Bool { ["inconclusive", "error"].contains(verificationStatus) }
}

public struct RemoteTask: Sendable, Identifiable, Equatable {
    public let id: String
    public let instruction: String
    public let status: String
    public let intervalMinutes: Int
    public let scheduleType: String
    public let runAt: String
    public let dailyTime: String
    public let timeZone: String
    public let pauseReason: String
    public let notice: String
    public let noticeZh: String
    public let stopping: Bool
    public let runs: Int
    public let maxRuns: Int
    public let repairs: Int
    public let maxRepairs: Int
    public let nextRunAt: Int64
    public let expiresAt: Int64
    public let lastResult: String
    public let history: [RemoteTaskCheck]

    public init(_ json: JSONObject) {
        id = json.text("id")
        instruction = json.text("instruction")
        status = json.text("status")
        intervalMinutes = json.int("intervalMinutes")
        let schedule = json.object("schedule")
        scheduleType = schedule?.text("type", fallback: "interval") ?? "interval"
        runAt = schedule?.text("at") ?? ""
        dailyTime = schedule?.text("time") ?? ""
        timeZone = schedule?.text("timeZone") ?? ""
        pauseReason = json.text("pauseReason")
        notice = json.text("notice")
        noticeZh = json.text("noticeZh")
        stopping = json.bool("stopping")
        runs = json.int("runs")
        maxRuns = json.int("maxRuns")
        repairs = json.int("repairs")
        maxRepairs = json.int("maxRepairs")
        nextRunAt = json.long("nextRunAt")
        expiresAt = json.long("expiresAt")
        lastResult = json.text("lastResult")
        history = json.objects("history").map(RemoteTaskCheck.init)
    }

    public var isPaused: Bool { status == "paused" }
    public var isRunning: Bool { status == "running" }
    public var canPause: Bool { !stopping && (status == "scheduled" || isRunning) }
    public var canCancel: Bool { !stopping && (canPause || isPaused) }
    public func scheduleLabel(chinese: Bool) -> String {
        if scheduleType == "once" { return chinese ? "执行一次" : "One time" }
        if scheduleType == "daily" { return chinese ? "每天 \(dailyTime)（\(timeZone)）" : "Daily at \(dailyTime) (\(timeZone))" }
        return chinese ? "每 \(intervalMinutes) 分钟" : "Every \(intervalMinutes) min"
    }
}

public struct RemoteTaskCheck: Sendable, Equatable {
    public let at: Int64
    public let message: String

    public init(_ json: JSONObject) {
        at = json.long("at")
        message = json.text("message")
    }
}

public struct RemoteQueueEntry: Sendable, Identifiable, Equatable {
    public let id: String
    public let source: String
    public let text: String
    public let state: String
    public let error: String
    /// Which device is holding the edit lease, when the entry is `editing`.
    public let editingBy: String
    /// How many files travel with this message.
    ///
    /// Only the count: the queue view names the files but the phone has nothing
    /// to do with them until the message starts, and a full name list per row
    /// would be the tallest thing on a screen that exists to be scanned.
    public let attachmentCount: Int

    public init(_ json: JSONObject) {
        id = json.text("id")
        source = json.text("source") == "desktop" ? "desktop" : "mobile"
        text = json.text("text")
        state = json.text("state")
        error = json.text("error")
        editingBy = json.text("editingBy")
        attachmentCount = json.objects("attachments").count
    }

    public var isStarting: Bool { state == "starting" }
    public var isEditing: Bool { state == "editing" }
    public var isPaused: Bool { state == "paused" }
    public var isFailed: Bool { state == "failed" }
}

public struct RemoteAutomation: Sendable, Equatable {
    public let goal: RemoteGoal?
    public let tasks: [RemoteTask]

    public init(_ json: JSONObject) {
        goal = json.object("goal").map(RemoteGoal.init)
        tasks = json.objects("tasks").map(RemoteTask.init)
    }
}

// MARK: - Artifacts

public struct RemoteArtifact: Sendable, Identifiable, Hashable {
    public let id: String
    public let name: String
    public let size: Int64
    public let ext: String

    public init(_ json: JSONObject) {
        id = json.text("id")
        name = json.text("name")
        size = json.long("size")
        ext = json.text("extension")
    }

    public init(id: String, name: String, size: Int64, ext: String) {
        self.id = id
        self.name = name
        self.size = size
        self.ext = ext
    }

    public var kind: ArtifactKind { ArtifactReferences.kind(of: name) }
}

/// A page of a conversation's files.
public struct RemoteArtifactPage: Sendable {
    public let items: [RemoteArtifact]
    /// Negative means the last page.
    public let nextOffset: Int64

    public init(_ json: JSONObject) {
        items = json.objects("artifacts").map(RemoteArtifact.init)
        nextOffset = json.long("nextOffset", fallback: -1)
    }

    public var isLast: Bool { nextOffset < 0 }

}

// MARK: - Snapshots

/// A conversation snapshot: the whole visible state of one session.
///
/// When `messages` is present, this is a replacement, not a delta. Everything
/// at or after its first message is authoritative and older cached rows only
/// survive if the desktop says there is more history behind them. A missing
/// messages array does not replace the visible transcript; Android makes the
/// same distinction in `MainActivity.applySnapshot`.
public struct RemoteSnapshot: Sendable {
    /// Current first list page attached to a background notification.
    public let conversationList: RemoteListPage?
    public let subagents: [RemoteSubtask]?
    public let conversation: RemoteConversation?
    /// The device's current permission, carried on every detail snapshot.
    public let permission: RemotePermission?
    /// Present only while this conversation is archived on the computer. It is
    /// separate from `permission`: the device still owns its pairing and the
    /// transcript is still readable; the conversation itself is read-only.
    public let archivedAt: Int64
    /// Whether this archive view still offers its one command: restore.
    public let canRestore: Bool
    /// Android only replaces rendered history when `messages` is an
    /// array. Missing, null and wrong-typed fields are not empty pages.
    public let hasMessages: Bool
    /// Paging needs an explicit, correctly typed cursor. A missing array or
    /// malformed cursor must not silently close the earlier-history control.
    public let hasHistoryPage: Bool
    public let historyVersion: String?
    public let historyReset: Bool
    public let historyPage: JSONObject?
    public let hasWorkbench: Bool
    public let messages: [RemoteMessage]
    public let live: RemoteLive?
    public let hasLive: Bool
    public let preparation: JSONObject?
    public let hasPreparation: Bool
    public let settings: RemoteSettings?
    public let automation: RemoteAutomation?
    public let hasAutomation: Bool
    public let queue: [RemoteQueueEntry]
    public let queueVersion: Int64
    public let queueSteeringGoalId: String
    public let hasQueueSteering: Bool
    /// Whether this desktop understands queued sends at all.
    ///
    /// Read from the *presence* of the field rather than its contents: a
    /// desktop that predates the message queue sends no `queue` key, and the
    /// phone must then neither show a queue nor ask for a send to be queued —
    /// the desktop would refuse `queue: true` as an unknown option. Android
    /// makes the same test with `snapshot.has("queue")`.
    public let canQueue: Bool
    /// Milliseconds; nil means there is no older page.
    public let nextBefore: Int64?
    public let instanceId: String
    public let cursor: Int64

    /// Whether the desktop still holds messages older than this page.
    ///
    /// Deliberately optimistic, and deliberately not just `nextBefore != nil`:
    /// Android reads it as `!has("nextBefore") || !isNull("nextBefore")`, so a
    /// desktop that never mentions paging counts as having earlier pages. That
    /// direction matters, because this flag decides whether cached rows behind
    /// the page are deleted — assuming "no older history" when the desktop only
    /// failed to say either way would drop rows the user could still scroll to,
    /// which shows up as missing messages rather than as an error. Only an
    /// explicit null means "this really is the start".
    public let olderAvailable: Bool

    public init(_ json: JSONObject) {
        conversationList = json.object("conversationList").map(RemoteListPage.init)
        olderAvailable = !json.has("nextBefore") || !json.isNull("nextBefore")
        subagents = json.has("subagents") ? json.objects("subagents").map(RemoteSubtask.init) : nil
        conversation = json.object("conversation").map(RemoteConversation.init)
        permission = RemotePermission(rawValue: json.text("permission"))
        archivedAt = json.object("archived")?.long("at") ?? 0
        canRestore = json.bool("canRestore")
        hasMessages = json.raw["messages"] is [Any]
        let pagingCursor = json.raw["nextBefore"]
        let numericCursor = (pagingCursor as? NSNumber).map {
            CFGetTypeID($0) != CFBooleanGetTypeID()
        } ?? false
        hasHistoryPage = hasMessages && json.array("messages").allSatisfy { JSONObject($0) != nil }
            && (pagingCursor is NSNull || numericCursor)
        historyVersion = json.string("historyVersion")
        historyReset = json.bool("historyReset")
        historyPage = RemoteHistorySync.extract(json)
        hasWorkbench = json.object("workbench") != nil
        messages = json.objects("messages").map(RemoteMessage.init)
        live = json.object("live").map(RemoteLive.init)
        hasLive = json.has("live")
        preparation = json.object("preparation")
        hasPreparation = json.has("preparation")
        settings = json.object("settings").map(RemoteSettings.init)
        automation = json.object("automation").map(RemoteAutomation.init)
        hasAutomation = json.has("automation")
        queue = json.objects("queue").map(RemoteQueueEntry.init)
        queueVersion = json.long("queueVersion", fallback: -1)
        queueSteeringGoalId = json.object("queueSteering")?.text("goalId") ?? ""
        hasQueueSteering = json.has("queueSteering")
        canQueue = json.has("queue")
        // Like Android's `isNull("nextBefore")`, absent and explicit null both
        // mean there is no paging cursor. `olderAvailable` above separately
        // keeps that distinction for history replacement.
        nextBefore = json.isNull("nextBefore") ? nil : json.long("nextBefore")
        instanceId = json.text("instanceId")
        cursor = json.long("cursor", fallback: -1)
    }
}

extension RemoteSnapshot {
    /// Whether this snapshot describes a conversation the computer archived.
    public var isArchived: Bool { archivedAt > 0 }
}

/// A page of the conversation list.
public struct RemoteListPage: Sendable {
    public let conversations: [RemoteConversation]
    /// Negative means the last page.
    public let nextOffset: Int64
    public let cursor: Int64
    public let instanceId: String
    public let workspaces: [RemoteWorkspace]
    public let includeUnassigned: Bool
    /// Present only on a desktop that advertises it in the list itself; an
    /// older one is asked separately, which is what Android's `listInfo` does.
    public let access: RemoteAccess?
    /// The engines the desktop advertises, or nil when it said nothing. Kept as
    /// nil-vs-empty because the two mean different things for a new
    /// conversation: silence falls back to the five defaults, an empty list
    /// offers none.
    public let engines: [String]?

    public init(_ json: JSONObject) {
        conversations = json.objects("conversations").map(RemoteConversation.init)
        nextOffset = json.long("nextOffset", fallback: -1)
        cursor = json.long("cursor", fallback: -1)
        instanceId = json.text("instanceId")
        workspaces = json.objects("workspaces").map(RemoteWorkspace.init)
        includeUnassigned = json.bool("includeUnassigned")
        access = json.has("protocol") ? RemoteAccess(json) : nil
        engines = json.has("engines") ? json.strings("engines") : nil
    }

    /// The engines to offer when creating a conversation on this computer.
    public var availableEngines: [RemoteEngine] { RemoteEngine.available(advertised: engines) }

    public var isLast: Bool { nextOffset < 0 }

    /// A pushed first page can replace the visible list only when it carries
    /// all metadata and covers the range the reader already opened.
    public func coversVisibleList(count: Int, searching: Bool) -> Bool {
        !searching && access != nil && engines != nil
            && (isLast || conversations.count >= count)
    }
}

// MARK: - Pairing

public struct PairRequestResult: Sendable {
    public let id: String
    public let claim: String
    public let expiresAt: Int64
    public let computerName: String

    public init(_ json: JSONObject) {
        id = json.text("id")
        claim = json.text("claim")
        expiresAt = json.long("expiresAt")
        computerName = json.text("computerName")
    }
}

/// The answer to a claim poll.
///
/// `permission` is optional on purpose. Android throws if the desktop answers
/// with anything other than `control` or `read`, because a permission the phone
/// does not understand would otherwise be stored and then quietly treated as a
/// known one. Defaulting to `.read` here would hide exactly that case, so the
/// claim keeps what the desktop said and the pairing flow decides.
public struct PairClaimResult: Sendable {
    public let state: String
    public let token: String
    public let permission: RemotePermission?
    public let deviceId: String

    public init(_ json: JSONObject) {
        state = json.text("state")
        token = json.text("token")
        permission = RemotePermission(rawValue: json.text("permission"))
        deviceId = json.text("deviceId")
    }

    public var approved: Bool { state == "approved" }

    /// Whether the answer is one the phone may store.
    ///
    /// Both halves are checked where the token is handed over: a malformed
    /// token would fail every later request as a 401, and an unknown permission
    /// would be stored as one this build understands.
    public var hasUsableCredentials: Bool {
        approved && Credential.isDeviceToken(token) && permission != nil && !deviceId.isEmpty
    }
}

// MARK: - Commands

public struct RemoteCodexResetPreview: Sendable {
    public let accountId: String
    public let email: String
    public let availableCount: Int?
    public let confirmationToken: String
    public let retry: Bool
    public let earliestExpiry: Date?

    public init(_ json: JSONObject, now: Date = Date()) {
        accountId = json.text("accountId")
        email = json.object("account")?.text("email") ?? ""
        let credits = json.object("credits")
        let count = credits?.int("availableCount", fallback: -1) ?? -1
        availableCount = count >= 0 ? count : nil
        confirmationToken = json.text("confirmationToken")
        retry = json.bool("retry")
        earliestExpiry = credits?.objects("credits").filter {
            $0.text("status") == "available" && $0.text("resetType") == "codexRateLimits"
                && $0.double("expiresAt") > now.timeIntervalSince1970
        }.map { Date(timeIntervalSince1970: $0.double("expiresAt")) }.min()
    }

    public var canConsume: Bool { !accountId.isEmpty && !confirmationToken.isEmpty }
}

public struct CommandResult: Sendable {
    public let ok: Bool
    public let state: String
    public let error: String
    public let userSeq: Int64?
    public let conversation: RemoteConversation?
    public let workspace: RemoteWorkspace?
    public let resetPreview: RemoteCodexResetPreview?
    public let outcome: String
    public let warning: String
    public let editToken: String

    public init(_ json: JSONObject) {
        ok = json.bool("ok")
        state = json.text("state")
        error = json.text("error")
        userSeq = json.isNull("userSeq") ? nil : json.long("userSeq")
        conversation = json.object("conversation").map(RemoteConversation.init)
        workspace = json.object("workspace").map(RemoteWorkspace.init)
        resetPreview = json.object("resetPreview").map { RemoteCodexResetPreview($0) }
        outcome = json.text("outcome")
        warning = json.text("warning")
        editToken = json.text("editToken")
    }
}
