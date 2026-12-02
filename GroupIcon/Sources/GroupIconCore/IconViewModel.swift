import AppKit
import Foundation
import UniformTypeIdentifiers

@MainActor
public final class IconViewModel: ObservableObject {
    @Published public var groupName: String = "Q4大促增长专项沟通群"
    @Published public var localStyle: LocalVisualStyle = .tactile3D
    @Published public var symbolName: String = "flame.fill"
    @Published public var showText: Bool = false
    @Published public var customDisplayText: String = ""
    @Published public var palette: ColorPalette = ColorPalette.presets[1]
    @Published public var shape: IconShape = .fullSquare
    @Published public var backgroundImage: NSImage?
    @Published public var overlayOpacity: Double = 0.35

    @Published public var aiSettings: AISettings
    @Published public private(set) var isGeneratingAI: Bool = false
    @Published public var errorMessage: String?
    @Published public private(set) var copiedFeedback: Bool = false

    private var hasManualSymbol = false
    private var hasManualPalette = false
    private let settingsURL: URL

    public init(settingsURL: URL? = nil) {
        if let settingsURL {
            self.settingsURL = settingsURL
        } else {
            let appSupport = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first!
            let dir = appSupport.appendingPathComponent("GroupIcon", isDirectory: true)
            try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
            self.settingsURL = dir.appendingPathComponent("ai_settings.json")
        }

        if let data = try? Data(contentsOf: self.settingsURL),
           let decoded = try? JSONDecoder().decode(AISettings.self, from: data) {
            self.aiSettings = decoded
        } else {
            self.aiSettings = AISettings()
        }
    }

    public var currentDesign: IconDesign {
        IconDesign(
            groupName: groupName,
            localStyle: localStyle,
            symbolName: symbolName,
            showText: showText,
            customDisplayText: customDisplayText,
            palette: palette,
            shape: shape,
            backgroundImage: backgroundImage,
            overlayOpacity: overlayOpacity
        )
    }

    public var previewImage: NSImage {
        IconRenderer.renderImage(for: currentDesign)
    }

    public var extractedPlaceholder: String {
        NameExtractor.extractCoreText(from: groupName)
    }

    public func updateGroupName(_ newValue: String) {
        groupName = newValue
        if !hasManualSymbol {
            symbolName = NameExtractor.matchSymbol(for: newValue)
        }
        if !hasManualPalette {
            palette = NameExtractor.suggestedPalette(for: newValue)
        }
    }

    public func selectSymbol(_ symbol: String) {
        hasManualSymbol = true
        symbolName = symbol
        backgroundImage = nil
    }

    public func selectPalette(_ newPalette: ColorPalette) {
        hasManualPalette = true
        palette = newPalette
        backgroundImage = nil
    }

    public func saveAISettings() {
        guard let data = try? JSONEncoder().encode(aiSettings) else { return }
        try? data.write(to: settingsURL, options: .atomic)
    }

    public func generateAIBackground() async -> Bool {
        errorMessage = nil
        saveAISettings()

        guard !aiSettings.activeKey.isEmpty else {
            errorMessage = AIBackgroundError.missingAPIKey.localizedDescription
            return false
        }

        isGeneratingAI = true
        defer { isGeneratingAI = false }

        do {
            let img = try await AIBackgroundClient.generateBackground(groupName: groupName, settings: aiSettings)
            backgroundImage = img
            return true
        } catch {
            errorMessage = error.localizedDescription
            return false
        }
    }

    public func clearAIBackground() {
        backgroundImage = nil
    }

    // MARK: - Export: Clipboard, Save Dialog, Drag File

    public func copyToPasteboard() {
        guard let pngData = IconRenderer.renderPNGData(for: currentDesign),
              let image = NSImage(data: pngData) else { return }

        let pb = NSPasteboard.general
        pb.clearContents()
        pb.setData(pngData, forType: .png)
        pb.writeObjects([image])

        copiedFeedback = true
        Task {
            try? await Task.sleep(nanoseconds: 1_500_000_000)
            copiedFeedback = false
        }
    }

    public func savePNGViaDialog() {
        guard let pngData = IconRenderer.renderPNGData(for: currentDesign) else { return }
        NSApplication.shared.activate(ignoringOtherApps: true)

        let panel = NSSavePanel()
        panel.allowedContentTypes = [.png]
        panel.canCreateDirectories = true
        panel.nameFieldStringValue = "\(safeFileBaseName())-icon.png"

        if panel.runModal() == .OK, let url = panel.url {
            try? pngData.write(to: url, options: .atomic)
        }
    }

    public func makeDragItemProvider() -> NSItemProvider {
        guard let pngData = IconRenderer.renderPNGData(for: currentDesign) else {
            return NSItemProvider()
        }
        let tempDir = FileManager.default.temporaryDirectory.appendingPathComponent("GroupIconDrag", isDirectory: true)
        try? FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
        let fileURL = tempDir.appendingPathComponent("\(safeFileBaseName())-icon.png")
        try? pngData.write(to: fileURL, options: .atomic)
        return NSItemProvider(contentsOf: fileURL) ?? NSItemProvider()
    }

    private func safeFileBaseName() -> String {
        let raw = customDisplayText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            ? extractedPlaceholder
            : customDisplayText.trimmingCharacters(in: .whitespacesAndNewlines)
        let invalid = CharacterSet(charactersIn: "/\\:?%*|\"<>")
        let cleaned = raw.components(separatedBy: invalid).joined(separator: "-")
        return cleaned.isEmpty ? "group" : cleaned
    }
}
