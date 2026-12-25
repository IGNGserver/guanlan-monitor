import CryptoKit
import Foundation
import Observation
import SwiftUI

@MainActor @Observable final class Updater {
    static let repository = "IGNGserver/guanlan-monitor"
    private static let feedURL = URL(string: "https://raw.githubusercontent.com/\(repository)/updates/updates.json")!
    private static let cacheFilename = "guanlan-updates.json"
    private static let maxFeedBytes = 4 * 1024 * 1024
    private static let autoCheckInterval: TimeInterval = 21600
    private static let autoCheckJitter: ClosedRange<TimeInterval> = 0...1800
    private static let manualCooldown: TimeInterval = 60
    private static let maxBackoff: TimeInterval = 21600

    struct Release: Codable, Sendable {
        let tag_name: String
        let version: String
        let prerelease: Bool
        let assets: [Asset]
        var body: String?

        var notes: String? {
            guard let text = body?.trimmingCharacters(in: .whitespacesAndNewlines), !text.isEmpty else { return nil }
            return String(text.prefix(16_000))
        }
    }

    struct Asset: Codable, Sendable, Equatable {
        let name: String
        let size: Int
        let browser_download_url: String
        let digest: String?
    }

    struct Feed: Codable, Sendable {
        let schemaVersion: Int
        let repository: String
        let releases: [Release]
    }

    enum UpdateError: LocalizedError {
        case invalid
        case http(Int)

        var errorDescription: String? {
            switch self {
            case .invalid:
                String(localized: "Update metadata or package verification failed.")
            case .http(let code):
                String(localized: "Update check failed with HTTP \(code).")
            }
        }
    }

    private let prefs = UserDefaults.standard
    private var feed: Feed?
    var release: Release?
    var file: URL?
    var state = ""
    enum Activity { case automatic, checking, downloading }
    private(set) var activity: Activity?
    @ObservationIgnored private var downloadTask: Task<Void, Never>?
    var loading: Bool { activity != nil }
    var channel = Updater.subscription(UserDefaults.standard.string(forKey: "updates.channel"),
                                       installed: Bundle.main.object(forInfoDictionaryKey: "DSCReleaseChannel") as? String) {
        didSet {
            prefs.set(channel, forKey: "updates.channel")
            select()
        }
    }

    nonisolated static func subscription(_ stored: String?, installed: String?) -> String {
        ["preview", "test", "prerelease"].contains(stored ?? installed ?? "stable") ? "preview" : "stable"
    }

    var current: String {
        if let custom = Bundle.main.object(forInfoDictionaryKey: "GuanlanVersion") as? String, !custom.isEmpty {
            return custom
        }
        return Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "0.0.0"
    }

    nonisolated static func versionKey(_ version: String) -> [Int]? {
        let parts = version.components(separatedBy: "-rev.")
        guard parts.count <= 2 else { return nil }
        let fields = parts[0].components(separatedBy: ".")
        guard fields.count == 3 else { return nil }
        var result: [Int] = []
        for field in fields + [parts.count == 2 ? parts[1] : "0"] {
            guard let n = Int(field), n >= 0, String(n) == field else { return nil }
            result.append(n)
        }
        guard parts.count == 1 || result[3] > 0 else { return nil }
        return result
    }

    static func asset(_ release: Release) -> Asset? {
        guard versionKey(release.version) != nil, release.tag_name == "v" + release.version else { return nil }
        let filename = "guanlan-ios-v\(release.version).ipa"
        let url = "https://github.com/\(repository)/releases/download/\(release.tag_name)/\(filename)"
        return release.assets.first { asset in
            guard asset.name == filename, asset.browser_download_url == url, asset.size > 0,
                  let digest = asset.digest, digest.hasPrefix("sha256:"), digest.count == 71 else { return false }
            return digest.dropFirst(7).allSatisfy { $0.isHexDigit && $0.isASCII }
        }
    }

    private func select() {
        let previous = release.flatMap(Self.asset)
        release = nil
        guard let feed, let installed = Self.versionKey(current) else {
            file = nil
            state = ""
            return
        }
        var best = installed
        for item in feed.releases {
            guard channel == "preview" || (!item.prerelease && !item.version.contains("-")),
                  let key = Self.versionKey(item.version), best.lexicographicallyPrecedes(key),
                  Self.asset(item) != nil else { continue }
            best = key
            release = item
        }
        // A foreground feed refresh can follow a transfer completed while inactive.
        if let previous, file != nil, release.flatMap(Self.asset) == previous {
            state = String(localized: "Download verified")
        } else {
            file = nil
            state = release == nil ? String(localized: "Up to date") : String(localized: "Update available")
        }
    }

    private func decode(_ data: Data) throws -> Feed {
        guard data.count <= Self.maxFeedBytes else { throw UpdateError.invalid }
        let doc = try JSONDecoder().decode(Feed.self, from: data)
        guard doc.schemaVersion == 1, doc.repository == Self.repository else { throw UpdateError.invalid }
        return doc
    }

    func check(manual: Bool) async {
        guard !loading else { return }
        let now = Date.now.timeIntervalSince1970
        let cache = URL.cachesDirectory.appendingPathComponent(Self.cacheFilename)
        activity = manual ? .checking : .automatic
        defer { activity = nil }
        let cached = await Task.detached(priority: .utility) { try? Data(contentsOf: cache) }.value
        guard !Task.isCancelled else { return }
        if feed == nil, let cached, let parsed = try? decode(cached) {
            feed = parsed
            select()
        }
        if now < prefs.double(forKey: "updates.retry") || now < prefs.double(forKey: "updates.attempt") + Self.manualCooldown {
            if manual { state = String(localized: "Retry later") }
            return
        }
        if !manual, feed != nil, now < prefs.double(forKey: "updates.next") { return }

        prefs.set(now, forKey: "updates.attempt")
        var retry: TimeInterval = 0
        do {
            var request = URLRequest(url: Self.feedURL, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 25)
            if let cached, (try? decode(cached)) != nil, let etag = prefs.string(forKey: "updates.etag") {
                request.setValue(etag, forHTTPHeaderField: "If-None-Match")
            }
            let (data, response) = try await URLSession.shared.data(for: request)
            guard let http = response as? HTTPURLResponse else { throw UpdateError.invalid }
            if http.statusCode == 304, let cached {
                feed = try decode(cached)
            } else if http.statusCode == 200 {
                let doc = try decode(data)
                try data.write(to: cache, options: .atomic)
                prefs.set(http.value(forHTTPHeaderField: "ETag"), forKey: "updates.etag")
                feed = doc
            } else {
                let wait = Double(http.value(forHTTPHeaderField: "Retry-After") ?? "") ?? 0
                let reset = Double(http.value(forHTTPHeaderField: "X-RateLimit-Reset") ?? "") ?? 0
                retry = max(wait, reset - now)
                throw UpdateError.http(http.statusCode)
            }
            select()
            prefs.set(0, forKey: "updates.failures")
            prefs.set(now + Self.autoCheckInterval + Double.random(in: Self.autoCheckJitter), forKey: "updates.next")
        } catch {
            if Task.isCancelled { return }
            let count = min(10, prefs.integer(forKey: "updates.failures") + 1)
            prefs.set(count, forKey: "updates.failures")
            let backoff = min(Self.maxBackoff, Self.manualCooldown * pow(2.0, Double(count - 1)))
            prefs.set(now + max(retry, backoff), forKey: "updates.retry")
            state = error.localizedDescription
        }
    }

    func download(
        transfer: @escaping @Sendable (URL) async throws -> (URL, URLResponse) = { try await URLSession.shared.download(from: $0) },
        read: @escaping @Sendable (URL) async throws -> Data = { try Data(contentsOf: $0, options: .mappedIfSafe) }
    ) {
        guard !loading, let release, let asset = Self.asset(release),
              let url = URL(string: asset.browser_download_url) else { return }
        activity = .downloading
        file = nil
        state = String(localized: "Update available")
        downloadTask = Task {
            await transferAndVerify(release, asset: asset, url: url, transfer: transfer, read: read)
            if !Task.isCancelled {
                activity = nil
                downloadTask = nil
            }
        }
    }

    func cancelDownload() {
        guard let task = downloadTask else { return }
        task.cancel()
        downloadTask = nil
        activity = nil
        state = URLError(.cancelled).localizedDescription
    }

    private func transferAndVerify(_ release: Release, asset: Asset, url: URL,
                                   transfer: @Sendable (URL) async throws -> (URL, URLResponse),
                                   read: @escaping @Sendable (URL) async throws -> Data) async {
        do {
            try Task.checkCancellation()
            let (local, response) = try await transfer(url)
            defer { try? FileManager.default.removeItem(at: local) }
            try Task.checkCancellation()
            guard (response as? HTTPURLResponse)?.statusCode == 200, response.url?.scheme == "https",
                  try local.resourceValues(forKeys: [.fileSizeKey]).fileSize == asset.size else {
                throw UpdateError.invalid
            }
            let digest = try await Task.detached {
                let data = try await read(local)
                return "sha256:" + SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
            }.value
            try Task.checkCancellation()
            guard self.release?.tag_name == release.tag_name, asset.digest?.lowercased() == digest else {
                throw UpdateError.invalid
            }
            let target = FileManager.default.temporaryDirectory.appendingPathComponent(asset.name)
            if FileManager.default.fileExists(atPath: target.path) {
                try FileManager.default.removeItem(at: target)
            }
            try FileManager.default.moveItem(at: local, to: target)
            file = target
            state = String(localized: "Download verified")
        } catch {
            if Task.isCancelled { return }
            state = error.localizedDescription
        }
    }
}

struct UpdateCard: View {
    @Environment(Updater.self) private var updater
    @Environment(\.scenePhase) private var phase
    @State private var checkRequested = false

    var body: some View {
        @Bindable var model = updater
        Group {
            Picker("Channel", selection: $model.channel) {
                Text("Stable").tag("stable")
                Text("Preview").tag("preview")
            }
            LabeledContent("Current version", value: updater.current)
            HStack(spacing: 12) {
                Text(updater.state.isEmpty ? String(localized: "Not checked") : updater.state)
                    .foregroundStyle(.secondary)
                Spacer()
                ProgressSlot(busy: updater.activity == .checking)
                Button("Check") { checkRequested = true }
                    .task(id: checkRequested && phase == .active) {
                        guard checkRequested, phase == .active else { return }
                        defer { checkRequested = false }
                        await updater.check(manual: true)
                    }
            }
            if let release = updater.release {
                if let notes = release.notes {
                    DisclosureGroup("Release notes") {
                        Text(verbatim: notes)
                            .font(.callout)
                            .textSelection(.enabled)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }
                }
                if let url = URL(string: "https://github.com/\(Updater.repository)/releases/tag/\(release.tag_name)") {
                    Link("View release on GitHub", destination: url)
                }
            }
            if let file = updater.file {
                ShareLink(item: file) {
                    Label("Share IPA", systemImage: "square.and.arrow.up")
                }
            } else if let release = updater.release {
                Button {
                    updater.download()
                } label: {
                    HStack {
                        Text("Download \(release.version)")
                        Spacer()
                        ProgressSlot(busy: updater.activity == .downloading)
                    }
                }
            }
        }
        .disabled(updater.loading)
        if updater.activity == .downloading {
            Button("Cancel", role: .cancel) { updater.cancelDownload() }
        }
    }
}
