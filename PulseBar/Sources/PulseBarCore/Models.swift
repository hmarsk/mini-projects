import Foundation

public enum CheckKind: String, Codable, CaseIterable, Identifiable, Sendable {
    case appOrProcess = "app"
    case localPort = "port"
    case webKeyword = "keyword"
    case webChange = "change"

    public var id: String { rawValue }

    public var title: String {
        switch self {
        case .appOrProcess: return "本机软件 / 进程"
        case .localPort: return "本地端口"
        case .webKeyword: return "网页关键字"
        case .webChange: return "网页变化监控"
        }
    }

    public var targetPlaceholder: String {
        switch self {
        case .appOrProcess: return "例如 Docker、Clash Verge、redis-server"
        case .localPort: return "例如 3000、6379、7890"
        case .webKeyword, .webChange: return "https://example.com"
        }
    }
}

public enum MonitorState: String, Codable, Equatable, Sendable {
    case unknown
    case ok
    case changed
    case failed
}

public struct MonitorItem: Identifiable, Codable, Equatable, Sendable {
    public var id: UUID
    public var name: String
    public var kind: CheckKind
    public var target: String
    public var keyword: String
    public var intervalSeconds: Int
    public var isEnabled: Bool

    public var state: MonitorState
    public var message: String
    public var lastCheckedAt: Date?
    public var baselineHash: String?
    public var latestHash: String?

    public init(
        id: UUID = UUID(),
        name: String,
        kind: CheckKind,
        target: String,
        keyword: String = "",
        intervalSeconds: Int = 60,
        isEnabled: Bool = true,
        state: MonitorState = .unknown,
        message: String = "等待首次检查",
        lastCheckedAt: Date? = nil,
        baselineHash: String? = nil,
        latestHash: String? = nil
    ) {
        self.id = id
        self.name = name
        self.kind = kind
        self.target = target
        self.keyword = keyword
        self.intervalSeconds = max(10, intervalSeconds)
        self.isEnabled = isEnabled
        self.state = state
        self.message = message
        self.lastCheckedAt = lastCheckedAt
        self.baselineHash = baselineHash
        self.latestHash = latestHash
    }
}

public struct CheckOutcome: Equatable, Sendable {
    public var state: MonitorState
    public var message: String
    public var contentHash: String?

    public init(state: MonitorState, message: String, contentHash: String? = nil) {
        self.state = state
        self.message = message
        self.contentHash = contentHash
    }
}
