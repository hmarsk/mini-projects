import AppKit
import Foundation
import XCTest
@testable import GroupIconCore

final class MockImageURLProtocol: URLProtocol {
    static var handler: ((URLRequest) throws -> (Int, Data))?

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        guard let handler = Self.handler, let url = request.url else {
            client?.urlProtocol(self, didFailWithError: URLError(.badServerResponse))
            return
        }
        do {
            let (status, data) = try handler(request)
            let resp = HTTPURLResponse(url: url, statusCode: status, httpVersion: "HTTP/1.1", headerFields: nil)!
            client?.urlProtocol(self, didReceive: resp, cacheStoragePolicy: .notAllowed)
            client?.urlProtocol(self, didLoad: data)
            client?.urlProtocolDidFinishLoading(self)
        } catch {
            client?.urlProtocol(self, didFailWithError: error)
        }
    }

    override func stopLoading() {}
}

final class GroupIconTests: XCTestCase {
    private func makeMockSession() -> URLSession {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [MockImageURLProtocol.self]
        return URLSession(configuration: config)
    }

    func testNameExtractorStripsTagsAndNoiseSuffixes() {
        XCTAssertEqual(NameExtractor.extractCoreText(from: "【紧急】Q4大促专项沟通群"), "Q4大促")
        XCTAssertEqual(NameExtractor.extractCoreText(from: "[外部] 支付重构研发群"), "支付重构")
        XCTAssertEqual(NameExtractor.extractCoreText(from: "AI智能体探索讨论组"), "AI智能")
        XCTAssertEqual(NameExtractor.extractCoreText(from: "设计评审群"), "设计评审")
    }

    func testLayoutLinesProduces2x2GridFor4Chars() {
        XCTAssertEqual(NameExtractor.layoutLines(for: "支付重构"), ["支付", "重构"])
        XCTAssertEqual(NameExtractor.layoutLines(for: "大促"), ["大促"])
        XCTAssertEqual(NameExtractor.layoutLines(for: "前端/联调"), ["前端", "联调"])
    }

    func testSemanticEmojiMatching() {
        XCTAssertEqual(NameExtractor.matchEmoji(for: "线上告警值班群"), "🚨")
        XCTAssertEqual(NameExtractor.matchEmoji(for: "双11大促冲刺群"), "🔥")
        XCTAssertEqual(NameExtractor.matchEmoji(for: "品牌视觉UI评审"), "🎨")
    }

    func testIconRendererOutputs512x512PNG() throws {
        let design = IconDesign(
            groupName: "支付重构研发群",
            badgeEmoji: "💻",
            showEmoji: true,
            palette: ColorPalette.presets[0],
            shape: .fullSquare
        )
        let pngData = try XCTUnwrap(IconRenderer.renderPNGData(for: design))
        XCTAssertGreaterThan(pngData.count, 1000)

        let rep = try XCTUnwrap(NSBitmapImageRep(data: pngData))
        XCTAssertEqual(rep.pixelsWide, 512)
        XCTAssertEqual(rep.pixelsHigh, 512)
    }

    func testOpenAICompatibleBase64AndURLParsing() async throws {
        let samplePNG = try XCTUnwrap(IconRenderer.renderPNGData(for: IconDesign(groupName: "测试")))
        let b64 = samplePNG.base64EncodedString()
        let session = makeMockSession()

        // 1. b64_json response
        MockImageURLProtocol.handler = { req in
            XCTAssertEqual(req.url?.absoluteString, "https://api.siliconflow.cn/v1/images/generations")
            let json = #"{"data":[{"b64_json":"\#(b64)"}]}"#
            return (200, Data(json.utf8))
        }

        var settings = AISettings(
            provider: .openAICompatible,
            openAIBaseURL: "https://api.siliconflow.cn",
            openAIKey: "sk-test",
            openAIModel: "black-forest-labs/FLUX.1-schnell"
        )
        let img1 = try await AIBackgroundClient.generateBackground(groupName: "测试群", settings: settings, session: session)
        XCTAssertGreaterThan(img1.size.width, 0)

        // 2. Temporary image URL response
        MockImageURLProtocol.handler = { req in
            if req.url?.host == "cdn.example.com" {
                return (200, samplePNG)
            }
            let json = #"{"data":[{"url":"https://cdn.example.com/generated.png"}]}"#
            return (200, Data(json.utf8))
        }
        settings.openAIBaseURL = "https://api.openai.com/v1/"
        let img2 = try await AIBackgroundClient.generateBackground(groupName: "测试群", settings: settings, session: session)
        XCTAssertGreaterThan(img2.size.width, 0)
    }

    func testGeminiInlineDataAndImagenParsing() async throws {
        let samplePNG = try XCTUnwrap(IconRenderer.renderPNGData(for: IconDesign(groupName: "Gemini")))
        let b64 = samplePNG.base64EncodedString()
        let session = makeMockSession()

        // 1. Gemini generateContent inlineData
        MockImageURLProtocol.handler = { req in
            XCTAssertTrue(req.url?.absoluteString.contains(":generateContent?key=gm-key") == true)
            let json = #"{"candidates":[{"content":{"parts":[{"inlineData":{"mimeType":"image/png","data":"\#(b64)"}}]}}]}"#
            return (200, Data(json.utf8))
        }

        var settings = AISettings(
            provider: .gemini,
            geminiKey: "gm-key",
            geminiModel: "gemini-2.0-flash-preview-image-generation"
        )
        let gmImg = try await AIBackgroundClient.generateBackground(groupName: "AI探索群", settings: settings, session: session)
        XCTAssertGreaterThan(gmImg.size.width, 0)

        // 2. Imagen predict bytesBase64Encoded
        MockImageURLProtocol.handler = { req in
            XCTAssertTrue(req.url?.absoluteString.contains(":predict?key=gm-key") == true)
            let json = #"{"predictions":[{"bytesBase64Encoded":"\#(b64)"}]}"#
            return (200, Data(json.utf8))
        }
        settings.geminiModel = "imagen-3.0-generate-002"
        let imagenImg = try await AIBackgroundClient.generateBackground(groupName: "AI探索群", settings: settings, session: session)
        XCTAssertGreaterThan(imagenImg.size.width, 0)
    }

    @MainActor
    func testViewModelSettingsPersistenceAndAutoUpdate() throws {
        let tempDir = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: tempDir) }

        let url = tempDir.appendingPathComponent("ai_settings.json")
        let vm = IconViewModel(settingsURL: url)
        vm.updateGroupName("线上故障应急群")
        XCTAssertEqual(vm.badgeEmoji, "🚨")
        XCTAssertEqual(vm.extractedPlaceholder, "线上故障")

        vm.aiSettings.provider = .gemini
        vm.aiSettings.geminiKey = "test-gemini-key"
        vm.saveAISettings()

        let reloaded = IconViewModel(settingsURL: url)
        XCTAssertEqual(reloaded.aiSettings.provider, .gemini)
        XCTAssertEqual(reloaded.aiSettings.geminiKey, "test-gemini-key")
    }
}
