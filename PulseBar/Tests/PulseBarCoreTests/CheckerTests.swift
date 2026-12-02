import Darwin
import Foundation
import XCTest
@testable import PulseBarCore

final class MockURLProtocol: URLProtocol {
    static var handler: ((URLRequest) throws -> (Int, String))?

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        guard let handler = Self.handler, let url = request.url else {
            client?.urlProtocol(self, didFailWithError: URLError(.badServerResponse))
            return
        }
        do {
            let (status, body) = try handler(request)
            let response = HTTPURLResponse(url: url, statusCode: status, httpVersion: "HTTP/1.1", headerFields: nil)!
            client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
            client?.urlProtocol(self, didLoad: Data(body.utf8))
            client?.urlProtocolDidFinishLoading(self)
        } catch {
            client?.urlProtocol(self, didFailWithError: error)
        }
    }

    override func stopLoading() {}
}

final class CheckerTests: XCTestCase {
    private func makeMockSession() -> URLSession {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [MockURLProtocol.self]
        return URLSession(configuration: config)
    }

    func testExtractVisibleTextStripsScriptsAndTags() {
        let html = """
        <html>
          <head><style>body { color: red; }</style></head>
          <body>
            <!-- dynamic token: 981723 -->
            <script>window.__NONCE__ = 'abc123';</script>
            <h1>Service Status</h1>
            <p>All Systems   Operational</p>
          </body>
        </html>
        """
        XCTAssertEqual(Checker.extractVisibleText(from: html), "Service Status All Systems Operational")
    }

    func testProcessMatching() {
        let samplePS = """
        /sbin/launchd
        /Applications/Docker.app/Contents/MacOS/Docker
        /opt/homebrew/opt/redis/bin/redis-server
        """
        XCTAssertTrue(Checker.matchesProcessOutput(samplePS, query: "docker"))
        XCTAssertTrue(Checker.matchesProcessOutput(samplePS, query: "redis-server"))
        XCTAssertFalse(Checker.matchesProcessOutput(samplePS, query: "nginx"))
    }

    func testLocalPortCheckDetectsOpenAndClosedPort() throws {
        let fd = socket(AF_INET, SOCK_STREAM, 0)
        XCTAssertGreaterThanOrEqual(fd, 0)

        var addr = sockaddr_in()
        addr.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
        addr.sin_family = sa_family_t(AF_INET)
        addr.sin_port = 0 // ephemeral port
        addr.sin_addr.s_addr = inet_addr("127.0.0.1")

        let bindRes = withUnsafePointer(to: &addr) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                Darwin.bind(fd, $0, socklen_t(MemoryLayout<sockaddr_in>.size))
            }
        }
        XCTAssertEqual(bindRes, 0)
        XCTAssertEqual(Darwin.listen(fd, 4), 0)

        var boundAddr = sockaddr_in()
        var len = socklen_t(MemoryLayout<sockaddr_in>.size)
        _ = withUnsafeMutablePointer(to: &boundAddr) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                Darwin.getsockname(fd, $0, &len)
            }
        }
        let port = UInt16(bigEndian: boundAddr.sin_port)
        XCTAssertGreaterThan(port, 0)

        let openOutcome = Checker.checkLocalPort(port, timeoutMs: 500)
        XCTAssertEqual(openOutcome.state, .ok)

        Darwin.close(fd)

        let closedOutcome = Checker.checkLocalPort(port, timeoutMs: 200)
        XCTAssertEqual(closedOutcome.state, .failed)
    }

    func testWebKeywordMatchAndMismatch() async {
        let session = makeMockSession()
        MockURLProtocol.handler = { _ in
            (200, "<html><body><div>当前库存：有货</div></body></html>")
        }

        let matched = await Checker.checkWebKeyword(urlString: "https://shop.example.com", keyword: "有货", session: session)
        XCTAssertEqual(matched.state, .ok)

        let missed = await Checker.checkWebKeyword(urlString: "https://shop.example.com", keyword: "售罄", session: session)
        XCTAssertEqual(missed.state, .failed)

        MockURLProtocol.handler = { _ in (503, "Unavailable") }
        let serverErr = await Checker.checkWebKeyword(urlString: "https://shop.example.com", keyword: "有货", session: session)
        XCTAssertEqual(serverErr.state, .failed)
        XCTAssertEqual(serverErr.message, "HTTP 503")
    }

    func testWebChangeIgnoresDynamicScriptAndDetectsRealChange() async {
        let session = makeMockSession()
        MockURLProtocol.handler = { _ in
            (200, "<html><script>var ts = 1001;</script><body>Version 1.0</body></html>")
        }

        // 1. Establish baseline
        let first = await Checker.checkWebChange(urlString: "https://release.example.com", baselineHash: nil, session: session)
        XCTAssertEqual(first.state, .ok)
        XCTAssertNotNil(first.contentHash)

        // 2. Script timestamp changes, visible body stays same -> no false positive
        MockURLProtocol.handler = { _ in
            (200, "<html><script>var ts = 9999;</script><body>Version 1.0</body></html>")
        }
        let second = await Checker.checkWebChange(urlString: "https://release.example.com", baselineHash: first.contentHash, session: session)
        XCTAssertEqual(second.state, .ok)

        // 3. Visible text changes -> state becomes .changed
        MockURLProtocol.handler = { _ in
            (200, "<html><script>var ts = 9999;</script><body>Version 2.0 Released!</body></html>")
        }
        let third = await Checker.checkWebChange(urlString: "https://release.example.com", baselineHash: first.contentHash, session: session)
        XCTAssertEqual(third.state, .changed)
        XCTAssertNotEqual(third.contentHash, first.contentHash)
    }

    @MainActor
    func testMonitorStorePersistenceAndAcknowledge() throws {
        let tempDir = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: tempDir) }

        let fileURL = tempDir.appendingPathComponent("monitors.json")
        let store = MonitorStore(storageURL: fileURL, startScheduler: false)
        XCTAssertEqual(store.items.count, 2) // default starter items

        for id in store.items.map(\.id) {
            store.delete(id: id)
        }
        XCTAssertTrue(store.items.isEmpty)

        // Reload from disk verifies persistence
        let reloaded = MonitorStore(storageURL: fileURL, startScheduler: false)
        XCTAssertTrue(reloaded.items.isEmpty)
    }
}
