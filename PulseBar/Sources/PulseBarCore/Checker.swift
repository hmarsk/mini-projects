import AppKit
import CryptoKit
import Darwin
import Foundation

public enum Checker {
    public static func run(for item: MonitorItem) async -> CheckOutcome {
        let trimmedTarget = item.target.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedTarget.isEmpty else {
            return CheckOutcome(state: .failed, message: "监控目标为空")
        }

        switch item.kind {
        case .appOrProcess:
            return checkAppOrProcess(named: trimmedTarget)
        case .localPort:
            guard let port = UInt16(trimmedTarget), port > 0 else {
                return CheckOutcome(state: .failed, message: "端口号无效")
            }
            return await Task.detached(priority: .utility) {
                checkLocalPort(port)
            }.value
        case .webKeyword:
            return await checkWebKeyword(urlString: trimmedTarget, keyword: item.keyword)
        case .webChange:
            return await checkWebChange(urlString: trimmedTarget, baselineHash: item.baselineHash)
        }
    }

    // MARK: - App / Process Check

    public static func checkAppOrProcess(named query: String) -> CheckOutcome {
        let needle = query.lowercased()

        // 1. Check GUI / Bundle applications via NSWorkspace
        let runningApps = NSWorkspace.shared.runningApplications
        for app in runningApps {
            let candidates = [
                app.localizedName,
                app.bundleIdentifier,
                app.executableURL?.lastPathComponent
            ].compactMap { $0?.lowercased() }

            if candidates.contains(where: { matchesProcessName($0, query: needle) }) {
                return CheckOutcome(state: .ok, message: "运行中")
            }
        }

        // 2. Fallback to process list via /bin/ps for background daemons
        if let output = runProcessList(), matchesProcessOutput(output, query: needle) {
            return CheckOutcome(state: .ok, message: "后台运行中")
        }

        return CheckOutcome(state: .failed, message: "未运行")
    }

    public static func matchesProcessOutput(_ psOutput: String, query: String) -> Bool {
        let needle = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !needle.isEmpty else { return false }

        for rawLine in psOutput.split(whereSeparator: \.isNewline) {
            let fullPath = rawLine.trimmingCharacters(in: .whitespaces)
            guard !fullPath.isEmpty else { continue }
            let baseName = (fullPath as NSString).lastPathComponent.lowercased()
            if matchesProcessName(baseName, query: needle) || fullPath.lowercased().contains("/\(needle)") {
                return true
            }
        }
        return false
    }

    private static func matchesProcessName(_ candidate: String, query: String) -> Bool {
        if candidate == query { return true }
        if candidate.hasSuffix(".\(query)") { return true } // bundle id suffix
        if candidate.contains(query) && query.count >= 3 { return true }
        return false
    }

    private static func runProcessList() -> String? {
        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: "/bin/ps")
        proc.arguments = ["-axo", "comm="]
        let pipe = Pipe()
        proc.standardOutput = pipe
        proc.standardError = FileHandle.nullDevice
        do {
            try proc.run()
            let data = pipe.fileHandleForReading.readDataToEndOfFile()
            proc.waitUntilExit()
            return String(data: data, encoding: .utf8)
        } catch {
            return nil
        }
    }

    // MARK: - Local TCP Port Check (IPv4 127.0.0.1 + IPv6 ::1)

    public static func checkLocalPort(_ port: UInt16, timeoutMs: Int32 = 800) -> CheckOutcome {
        let start = DispatchTime.now()
        let alive = isIPv4LoopbackOpen(port: port, timeoutMs: timeoutMs)
            || isIPv6LoopbackOpen(port: port, timeoutMs: timeoutMs)

        if alive {
            let ms = Int((DispatchTime.now().uptimeNanoseconds - start.uptimeNanoseconds) / 1_000_000)
            return CheckOutcome(state: .ok, message: "端口已监听 (\(max(1, ms))ms)")
        }
        return CheckOutcome(state: .failed, message: "端口 \(port) 未监听")
    }

    private static func isIPv4LoopbackOpen(port: UInt16, timeoutMs: Int32) -> Bool {
        let fd = socket(AF_INET, SOCK_STREAM, 0)
        guard fd >= 0 else { return false }
        defer { close(fd) }

        var addr = sockaddr_in()
        addr.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
        addr.sin_family = sa_family_t(AF_INET)
        addr.sin_port = port.bigEndian
        addr.sin_addr.s_addr = inet_addr("127.0.0.1")

        return withUnsafePointer(to: &addr) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { ptr in
                connectWithTimeout(fd: fd, addr: ptr, addrLen: socklen_t(MemoryLayout<sockaddr_in>.size), timeoutMs: timeoutMs)
            }
        }
    }

    private static func isIPv6LoopbackOpen(port: UInt16, timeoutMs: Int32) -> Bool {
        let fd = socket(AF_INET6, SOCK_STREAM, 0)
        guard fd >= 0 else { return false }
        defer { close(fd) }

        var addr = sockaddr_in6()
        addr.sin6_len = UInt8(MemoryLayout<sockaddr_in6>.size)
        addr.sin6_family = sa_family_t(AF_INET6)
        addr.sin6_port = port.bigEndian
        inet_pton(AF_INET6, "::1", &addr.sin6_addr)

        return withUnsafePointer(to: &addr) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { ptr in
                connectWithTimeout(fd: fd, addr: ptr, addrLen: socklen_t(MemoryLayout<sockaddr_in6>.size), timeoutMs: timeoutMs)
            }
        }
    }

    private static func connectWithTimeout(fd: Int32, addr: UnsafePointer<sockaddr>, addrLen: socklen_t, timeoutMs: Int32) -> Bool {
        let flags = fcntl(fd, F_GETFL, 0)
        _ = fcntl(fd, F_SETFL, flags | O_NONBLOCK)

        let res = connect(fd, addr, addrLen)
        if res == 0 { return true }
        guard errno == EINPROGRESS else { return false }

        var pfd = pollfd(fd: fd, events: Int16(POLLOUT), revents: 0)
        let pollRes = poll(&pfd, 1, timeoutMs)
        guard pollRes > 0 else { return false }

        var soError: Int32 = 0
        var len = socklen_t(MemoryLayout<Int32>.size)
        guard getsockopt(fd, SOL_SOCKET, SO_ERROR, &soError, &len) == 0 else { return false }
        return soError == 0
    }

    // MARK: - Web Keyword & Change Check

    public static func checkWebKeyword(urlString: String, keyword: String, session: URLSession? = nil) async -> CheckOutcome {
        let start = Date()
        switch await fetchWebPage(urlString: urlString, session: session ?? defaultSession) {
        case .failure(let reason):
            return CheckOutcome(state: .failed, message: reason)
        case .success(let html):
            let ms = max(1, Int(Date().timeIntervalSince(start) * 1000))
            let trimmedKeyword = keyword.trimmingCharacters(in: .whitespacesAndNewlines)
            if trimmedKeyword.isEmpty {
                return CheckOutcome(state: .ok, message: "正常 (\(ms)ms)")
            }
            let visible = extractVisibleText(from: html)
            if visible.localizedCaseInsensitiveContains(trimmedKeyword) || html.localizedCaseInsensitiveContains(trimmedKeyword) {
                return CheckOutcome(state: .ok, message: "匹配「\(trimmedKeyword)」(\(ms)ms)")
            } else {
                return CheckOutcome(state: .failed, message: "未找到「\(trimmedKeyword)」")
            }
        }
    }

    public static func checkWebChange(urlString: String, baselineHash: String?, session: URLSession? = nil) async -> CheckOutcome {
        let start = Date()
        switch await fetchWebPage(urlString: urlString, session: session ?? defaultSession) {
        case .failure(let reason):
            return CheckOutcome(state: .failed, message: reason)
        case .success(let html):
            let ms = max(1, Int(Date().timeIntervalSince(start) * 1000))
            let normalized = extractVisibleText(from: html)
            let hash = sha256Hex(normalized)

            guard let baseline = baselineHash, !baseline.isEmpty else {
                return CheckOutcome(state: .ok, message: "已建立基准 (\(ms)ms)", contentHash: hash)
            }
            if baseline == hash {
                return CheckOutcome(state: .ok, message: "无变动 (\(ms)ms)", contentHash: hash)
            } else {
                return CheckOutcome(state: .changed, message: "检测到页面内容变化", contentHash: hash)
            }
        }
    }

    public static func extractVisibleText(from html: String) -> String {
        var text = html
        let patterns = [
            "(?is)<script[^>]*>.*?</script>",
            "(?is)<style[^>]*>.*?</style>",
            "(?is)<noscript[^>]*>.*?</noscript>",
            "(?s)<!--.*?-->",
            "<[^>]+>"
        ]
        for pattern in patterns {
            if let regex = try? NSRegularExpression(pattern: pattern) {
                let range = NSRange(text.startIndex..., in: text)
                text = regex.stringByReplacingMatches(in: text, range: range, withTemplate: " ")
            }
        }
        return text
            .components(separatedBy: .whitespacesAndNewlines)
            .filter { !$0.isEmpty }
            .joined(separator: " ")
    }

    public static func sha256Hex(_ input: String) -> String {
        let digest = SHA256.hash(data: Data(input.utf8))
        return digest.map { String(format: "%02x", $0) }.joined()
    }

    private enum FetchResult {
        case success(String)
        case failure(String)
    }

    private static let defaultSession: URLSession = {
        let config = URLSessionConfiguration.ephemeral
        config.timeoutIntervalForRequest = 10
        config.timeoutIntervalForResource = 15
        config.requestCachePolicy = .reloadIgnoringLocalCacheData
        return URLSession(configuration: config)
    }()

    private static func fetchWebPage(urlString: String, session: URLSession) async -> FetchResult {
        let normalizedURLString: String
        if urlString.lowercased().hasPrefix("http://") || urlString.lowercased().hasPrefix("https://") {
            normalizedURLString = urlString
        } else {
            normalizedURLString = "https://\(urlString)"
        }

        guard let url = URL(string: normalizedURLString), url.host != nil else {
            return .failure("URL 格式无效")
        }

        var req = URLRequest(url: url)
        req.cachePolicy = .reloadIgnoringLocalCacheData
        req.setValue("Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) PulseBar/0.1", forHTTPHeaderField: "User-Agent")

        do {
            let (data, response) = try await session.data(for: req)
            if let http = response as? HTTPURLResponse, !(200...299).contains(http.statusCode) {
                return .failure("HTTP \(http.statusCode)")
            }
            let body = String(data: data, encoding: .utf8)
                ?? String(data: data, encoding: .isoLatin1)
                ?? ""
            return .success(body)
        } catch let err as URLError {
            switch err.code {
            case .timedOut:
                return .failure("请求超时")
            case .cannotFindHost, .cannotConnectToHost, .notConnectedToInternet:
                return .failure("无法连接目标站点")
            default:
                return .failure("请求失败 (\(err.code.rawValue))")
            }
        } catch {
            return .failure("请求异常")
        }
    }
}
