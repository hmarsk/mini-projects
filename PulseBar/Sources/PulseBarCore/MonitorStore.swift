import AppKit
import Foundation
import UserNotifications

@MainActor
public final class MonitorStore: ObservableObject {
    @Published public private(set) var items: [MonitorItem] = []
    @Published public private(set) var isRefreshing: Bool = false

    private let storageURL: URL
    private var timerTask: Task<Void, Never>?
    private var checkingIDs: Set<UUID> = []

    public init(storageURL: URL? = nil, startScheduler: Bool = true) {
        if let storageURL {
            self.storageURL = storageURL
        } else {
            let appSupport = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first!
            let dir = appSupport.appendingPathComponent("PulseBar", isDirectory: true)
            try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
            self.storageURL = dir.appendingPathComponent("monitors.json")
        }

        load()
        requestNotificationPermissionIfNeeded()

        if startScheduler {
            startLoop()
        }
    }

    deinit {
        timerTask?.cancel()
    }

    // MARK: - Summary Counters

    public var failedCount: Int {
        items.filter { $0.isEnabled && $0.state == .failed }.count
    }

    public var changedCount: Int {
        items.filter { $0.isEnabled && $0.state == .changed }.count
    }

    public var activeCount: Int {
        items.filter(\.isEnabled).count
    }

    // MARK: - CRUD Actions

    public func add(name: String, kind: CheckKind, target: String, keyword: String, intervalSeconds: Int) {
        let cleanTarget = target.trimmingCharacters(in: .whitespacesAndNewlines)
        let displayName = name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? cleanTarget : name.trimmingCharacters(in: .whitespacesAndNewlines)

        let item = MonitorItem(
            name: displayName,
            kind: kind,
            target: cleanTarget,
            keyword: keyword.trimmingCharacters(in: .whitespacesAndNewlines),
            intervalSeconds: intervalSeconds
        )
        items.append(item)
        save()

        Task {
            await checkItem(id: item.id)
        }
    }

    public func delete(id: UUID) {
        items.removeAll { $0.id == id }
        save()
    }

    public func toggleEnabled(id: UUID) {
        guard let idx = items.firstIndex(where: { $0.id == id }) else { return }
        items[idx].isEnabled.toggle()
        if !items[idx].isEnabled {
            items[idx].message = "已暂停"
        } else {
            items[idx].message = "等待检查..."
        }
        save()

        if items[idx].isEnabled {
            Task { await checkItem(id: id) }
        }
    }

    public func acknowledgeChange(id: UUID, openInBrowser: Bool) {
        guard let idx = items.firstIndex(where: { $0.id == id }) else { return }
        if let latest = items[idx].latestHash {
            items[idx].baselineHash = latest
        }
        items[idx].state = .ok
        items[idx].message = "已确认最新内容"
        let target = items[idx].target
        save()

        if openInBrowser {
            openTargetURL(target)
        }
    }

    public func openTargetURL(_ raw: String) {
        let urlStr = (raw.lowercased().hasPrefix("http://") || raw.lowercased().hasPrefix("https://")) ? raw : "https://\(raw)"
        if let url = URL(string: urlStr) {
            NSWorkspace.shared.open(url)
        }
    }

    // MARK: - Refresh & Scheduler

    public func refreshAll() async {
        guard !isRefreshing else { return }
        isRefreshing = true
        let enabledIDs = items.filter(\.isEnabled).map(\.id)
        await withTaskGroup(of: Void.self) { group in
            for id in enabledIDs {
                group.addTask {
                    await self.checkItem(id: id)
                }
            }
        }
        isRefreshing = false
    }

    public func checkItem(id: UUID) async {
        guard !checkingIDs.contains(id),
              let snapshot = items.first(where: { $0.id == id }),
              snapshot.isEnabled else { return }

        checkingIDs.insert(id)
        defer { checkingIDs.remove(id) }

        let outcome = await Checker.run(for: snapshot)

        guard let idx = items.firstIndex(where: { $0.id == id }) else { return }
        let previousState = items[idx].state
        items[idx].lastCheckedAt = Date()

        if items[idx].kind == .webChange {
            if let hash = outcome.contentHash {
                items[idx].latestHash = hash
                if items[idx].baselineHash == nil {
                    items[idx].baselineHash = hash
                }
            }
            // Keep .changed pinned until user acknowledges unless request itself failed
            if previousState == .changed && outcome.state == .ok && items[idx].baselineHash != items[idx].latestHash {
                items[idx].state = .changed
            } else {
                items[idx].state = outcome.state
                items[idx].message = outcome.message
            }
        } else {
            items[idx].state = outcome.state
            items[idx].message = outcome.message
        }

        let current = items[idx]
        save()

        if current.state == .failed && previousState != .failed {
            sendNotification(title: "⚠️ \(current.name) 状态异常", body: current.message)
        } else if current.state == .changed && previousState != .changed {
            sendNotification(title: "🔔 \(current.name) 页面有更新", body: "点击菜单栏查看并确认最新内容")
        }
    }

    private func startLoop() {
        timerTask = Task { [weak self] in
            await self?.refreshAll()
            while !Task.isCancelled {
                try? await Task.sleep(nanoseconds: 5_000_000_000)
                guard let self else { break }
                await self.checkDueItems()
            }
        }
    }

    private func checkDueItems() async {
        let now = Date()
        let dueIDs = items.compactMap { item -> UUID? in
            guard item.isEnabled else { return nil }
            guard let last = item.lastCheckedAt else { return item.id }
            return now.timeIntervalSince(last) >= Double(item.intervalSeconds) ? item.id : nil
        }
        guard !dueIDs.isEmpty else { return }

        await withTaskGroup(of: Void.self) { group in
            for id in dueIDs {
                group.addTask {
                    await self.checkItem(id: id)
                }
            }
        }
    }

    // MARK: - Persistence

    private func load() {
        if let data = try? Data(contentsOf: storageURL),
           let decoded = try? JSONDecoder().decode([MonitorItem].self, from: data) {
            self.items = decoded
            return
        }

        // First launch starter examples (can be deleted anytime)
        self.items = [
            MonitorItem(name: "Finder 进程", kind: .appOrProcess, target: "Finder", intervalSeconds: 60),
            MonitorItem(name: "Example 站点关键字", kind: .webKeyword, target: "https://example.com", keyword: "Example Domain", intervalSeconds: 120)
        ]
        save()
    }

    private func save() {
        guard let data = try? JSONEncoder().encode(items) else { return }
        try? data.write(to: storageURL, options: .atomic)
    }

    // MARK: - Safe macOS Notifications

    private var canUseUserNotifications: Bool {
        Bundle.main.bundleURL.pathExtension == "app" && Bundle.main.bundleIdentifier != nil
    }

    private func requestNotificationPermissionIfNeeded() {
        guard canUseUserNotifications else { return }
        UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound]) { _, _ in }
    }

    private func sendNotification(title: String, body: String) {
        guard canUseUserNotifications else { return }
        let content = UNMutableNotificationContent()
        content.title = title
        content.body = body
        content.sound = .default

        let req = UNNotificationRequest(identifier: UUID().uuidString, content: content, trigger: nil)
        UNUserNotificationCenter.current().add(req)
    }
}
