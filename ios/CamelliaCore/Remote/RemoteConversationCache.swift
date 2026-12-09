import Foundation

/// Small, encrypted latest pages. Permissions and live state come from the stream.
final class RemoteConversationCache {
    private let directory: URL
    private let keys: SecretKeyStore
    private let io = DispatchQueue(label: "app.camellia.remote-history-cache", qos: .utility)
    private let limit = 4 * 1024 * 1024

    init(directory: URL, keys: SecretKeyStore) {
        self.directory = directory
        self.keys = keys
    }

    func load(address: String, token: String, id: String) -> JSONObject? {
        let url = location(address: address, token: token, id: id)
        return io.sync {
            guard let length = try? url.resourceValues(forKeys: [.fileSizeKey]).fileSize,
                  length <= limit * 2, let bytes = try? Data(contentsOf: url),
                  let body = try? JSONBody.object(bytes), let envelope = SealedCredential(json: body),
                  let opened = try? CredentialSeal.open(envelope, using: keys.key(), context: context(url)),
                  let page = try? JSONBody.object(opened), page.object("conversation")?.text("id") == id else { return nil }
            return RemoteHistorySync.extract(page)
        }
    }

    func save(_ page: JSONObject, address: String, token: String, id: String) {
        let url = location(address: address, token: token, id: id)
        io.async { [self] in
            guard let bytes = try? JSONSerialization.data(withJSONObject: page.raw),
                  bytes.count <= limit,
                  let sealed = try? CredentialSeal.seal(bytes, using: keys.key(), context: context(url)),
                  let envelope = try? JSONSerialization.data(withJSONObject: sealed.json) else { return }
            do {
                try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
                try envelope.write(to: url, options: .atomic)
                try? (url as NSURL).setResourceValue(URLFileProtection.complete, forKey: .fileProtectionKey)
                evict(keeping: url)
            } catch { /* The stream can restore a missing cache entry. */ }
        }
    }

    func remove(address: String, token: String, id: String? = nil) {
        let owner = RemoteListCache.key(address: address, token: token) + "-"
        io.async { [self] in
            if let id {
                try? FileManager.default.removeItem(at: location(address: address, token: token, id: id))
            } else {
                for file in files() where file.lastPathComponent.hasPrefix(owner) {
                    try? FileManager.default.removeItem(at: file)
                }
            }
        }
    }

    private func location(address: String, token: String, id: String) -> URL {
        directory.appendingPathComponent(RemoteListCache.key(address: address, token: token) + "-" + id.sha256)
    }

    private func context(_ url: URL) -> String { "camellia.remote.history.v1/" + url.lastPathComponent }

    private func files() -> [URL] {
        let keys: [URLResourceKey] = [.fileSizeKey, .contentModificationDateKey, .isRegularFileKey]
        let entries = (try? FileManager.default.contentsOfDirectory(at: directory, includingPropertiesForKeys: keys,
                                                                   options: .skipsHiddenFiles)) ?? []
        return entries.filter {
            $0.lastPathComponent.range(of: "^[a-f0-9]{64}-[a-f0-9]{64}$", options: .regularExpression) != nil
                && (try? $0.resourceValues(forKeys: [.isRegularFileKey]).isRegularFile) == true
        }
    }

    private func evict(keeping url: URL) {
        let entries = files().compactMap { file -> (URL, Int, Date)? in
            guard let values = try? file.resourceValues(forKeys: [.fileSizeKey, .contentModificationDateKey]),
                  let size = values.fileSize else { return nil }
            return (file, size, values.contentModificationDate ?? .distantPast)
        }.sorted { $0.2 < $1.2 }
        var count = entries.count, bytes = entries.reduce(0) { $0 + $1.1 }
        for (file, size, _) in entries where file != url {
            guard count > 8 || bytes > 16 * 1024 * 1024 else { break }
            if (try? FileManager.default.removeItem(at: file)) != nil { count -= 1; bytes -= size }
        }
    }
}
