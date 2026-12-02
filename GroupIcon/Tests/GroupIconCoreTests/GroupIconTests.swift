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

    func testSemanticSFSymbolMatchingExistsOnMacOS() {
        XCTAssertEqual(NameExtractor.matchSymbol(for: "线上告警值班群"), "bolt.fill")
        XCTAssertEqual(NameExtractor.matchSymbol(for: "双11大促冲刺群"), "flame.fill")
        XCTAssertEqual(NameExtractor.matchSymbol(for: "品牌视觉UI评审"), "paintbrush.pointed.fill")
        XCTAssertEqual(NameExtractor.matchSymbol(for: "支付架构研发群"), "terminal.fill")

        // Ensure every curated preset SF Symbol resolves natively on macOS
        for preset in SymbolPreset.common {
            XCTAssertNotNil(
                NSImage(systemSymbolName: preset.symbol, accessibilityDescription: nil),
                "Missing SF Symbol: \(preset.symbol)"
            )
        }
    }

    func testNameExtractorStripsTagsAndNoiseSuffixes() {
        XCTAssertEqual(NameExtractor.extractCoreText(from: "【紧急】Q4大促专项沟通群"), "Q4大促")
        XCTAssertEqual(NameExtractor.extractCoreText(from: "[外部] 支付重构研发群"), "支付重构")
    }

    func testPureGraphicAndOptionalTextRender512x512PNG() throws {
        // 1. Default pure graphic 3D tactile style (showText = false)
        let pure3D = IconDesign(
            groupName: "支付重构研发群",
            localStyle: .tactile3D,
            symbolName: "terminal.fill",
            showText: false,
            palette: ColorPalette.presets[0]
        )
        let png3D = try XCTUnwrap(IconRenderer.renderPNGData(for: pure3D))
        let rep3D = try XCTUnwrap(NSBitmapImageRep(data: png3D))
        XCTAssertEqual(rep3D.pixelsWide, 512)
        XCTAssertEqual(rep3D.pixelsHigh, 512)

        // 2. Minimal vector style with optional text enabled
        var vectorWithText = pure3D
        vectorWithText.localStyle = .minimalVector
        vectorWithText.showText = true
        let pngVec = try XCTUnwrap(IconRenderer.renderPNGData(for: vectorWithText))
        XCTAssertGreaterThan(pngVec.count, 1000)
    }

    func testAIStylePromptAndDualProtocolParsing() async throws {
        let prompt3D = AIBackgroundClient.buildPrompt(for: "发版群", style: .clay3D)
        XCTAssertTrue(prompt3D.contains("3D tactile icon"))
        XCTAssertTrue(prompt3D.contains("NO text"))

        let samplePNG = try XCTUnwrap(IconRenderer.renderPNGData(for: IconDesign(groupName: "测试")))
        let b64 = samplePNG.base64EncodedString()
        let session = makeMockSession()

        MockImageURLProtocol.handler = { _ in
            let json = #"{"data":[{"b64_json":"\#(b64)"}]}"#
            return (200, Data(json.utf8))
        }
        let openAISettings = AISettings(
            provider: .openAICompatible,
            iconStyle: .flatVector,
            openAIBaseURL: "https://api.siliconflow.cn",
            openAIKey: "sk-test"
        )
        let img1 = try await AIBackgroundClient.generateBackground(groupName: "测试群", settings: openAISettings, session: session)
        XCTAssertGreaterThan(img1.size.width, 0)

        MockImageURLProtocol.handler = { _ in
            let json = #"{"candidates":[{"content":{"parts":[{"inlineData":{"mimeType":"image/png","data":"\#(b64)"}}]}}]}"#
            return (200, Data(json.utf8))
        }
        let geminiSettings = AISettings(
            provider: .gemini,
            iconStyle: .glassmorphism,
            geminiKey: "gm-key"
        )
        let img2 = try await AIBackgroundClient.generateBackground(groupName: "AI探索群", settings: geminiSettings, session: session)
        XCTAssertGreaterThan(img2.size.width, 0)
    }

    @MainActor
    func testViewModelDefaultsToPureGraphicAndPersistsStyle() throws {
        let tempDir = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: tempDir) }

        let url = tempDir.appendingPathComponent("ai_settings.json")
        let vm = IconViewModel(settingsURL: url)
        XCTAssertFalse(vm.showText)
        vm.updateGroupName("线上故障应急群")
        XCTAssertEqual(vm.symbolName, "bolt.fill")

        vm.aiSettings.iconStyle = .glassmorphism
        vm.saveAISettings()

        let reloaded = IconViewModel(settingsURL: url)
        XCTAssertEqual(reloaded.aiSettings.iconStyle, .glassmorphism)
    }
}
