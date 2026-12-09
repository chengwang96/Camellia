import Foundation

/// Reassembles history changes before handing snapshots to the UI coalescer.
struct RemoteHistorySync {
    struct MissingBase: Error {}
    var page: JSONObject?

    var version: String? {
        guard let value = page?.string("historyVersion"),
              value.range(of: "^[a-f0-9]{64}$", options: .regularExpression) != nil else { return nil }
        return value
    }

    var checkpoint: String? {
        Self.checkpoint(page)
    }

    private static func checkpoint(_ snapshot: JSONObject?) -> String? {
        guard let value = snapshot?.raw["historyResume"] as? String,
              value.range(of: #"^[a-f0-9-]{36}\.\d{1,16}$"#, options: .regularExpression) != nil else { return nil }
        return value
    }

    static func extract(_ snapshot: JSONObject) -> JSONObject? {
        guard snapshot.raw["messages"] is [[String: Any]], snapshot.object("conversation") != nil else { return nil }
        let fields = ["conversation", "messages", "historyVersion", "historyResume", "instanceId", "cursor", "nextBefore"]
        return JSONObject(dictionary: snapshot.raw.filter { fields.contains($0.key) })
    }

    mutating func apply(_ snapshot: JSONObject, first: Bool) throws -> JSONObject {
        var value = snapshot.raw
        if let base = value["historyAppendFrom"] as? String {
            guard base == checkpoint, Self.checkpoint(snapshot) != nil,
                  let page, let incoming = value["messages"] as? [[String: Any]],
                  let cached = page.raw["messages"] as? [[String: Any]] else { throw MissingBase() }
            let all = cached + incoming
            var recent: [[String: Any]] = []
            var bytes = 0
            for row in all.suffix(200).reversed() {
                bytes += try JSONSerialization.data(withJSONObject: row).count
                if !recent.isEmpty && bytes > 2 * 1024 * 1024 { break }
                recent.append(row)
            }
            value["messages"] = Array(recent.reversed())
            value["nextBefore"] = recent.count < all.count ? recent.last?["seq"] : page.raw["nextBefore"]
            value.removeValue(forKey: "historyAppendFrom")
        } else if first, !(value["messages"] is [Any]), let remoteVersion = snapshot.string("historyVersion") {
            guard let page, version == remoteVersion else {
                throw MissingBase()
            }
            value["messages"] = page.raw["messages"]
            value["nextBefore"] = page.raw["nextBefore"]
        }
        let merged = JSONObject(dictionary: value)
        if let latest = Self.extract(merged) { page = latest }
        return merged
    }
}
