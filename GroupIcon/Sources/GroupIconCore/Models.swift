import AppKit
import Foundation

public enum AIProvider: String, Codable, CaseIterable, Identifiable, Sendable {
    case openAICompatible = "openai"
    case gemini = "gemini"

    public var id: String { rawValue }

    public var title: String {
        switch self {
        case .openAICompatible: return "OpenAI 兼容接口"
        case .gemini: return "Google Gemini"
        }
    }

    public var defaultBaseURL: String {
        switch self {
        case .openAICompatible: return "https://api.openai.com/v1"
        case .gemini: return "https://generativelanguage.googleapis.com"
        }
    }

    public var defaultModel: String {
        switch self {
        case .openAICompatible: return "gpt-image-1"
        case .gemini: return "gemini-2.0-flash-preview-image-generation"
        }
    }
}

public enum AIIconStyle: String, Codable, CaseIterable, Identifiable, Sendable {
    case clay3D = "3d"
    case flatVector = "vector"
    case glassmorphism = "glass"

    public var id: String { rawValue }

    public var title: String {
        switch self {
        case .clay3D: return "3D 质感"
        case .flatVector: return "极简矢量"
        case .glassmorphism: return "毛玻璃"
        }
    }
}

public enum LocalVisualStyle: String, Codable, CaseIterable, Identifiable, Sendable {
    case minimalVector = "minimal"
    case tactile3D = "tactile3d"

    public var id: String { rawValue }

    public var title: String {
        switch self {
        case .minimalVector: return "极简矢量"
        case .tactile3D: return "3D 质感徽章"
        }
    }
}

public struct AISettings: Codable, Equatable, Sendable {
    public var provider: AIProvider
    public var iconStyle: AIIconStyle
    public var openAIBaseURL: String
    public var openAIKey: String
    public var openAIModel: String

    public var geminiBaseURL: String
    public var geminiKey: String
    public var geminiModel: String

    public init(
        provider: AIProvider = .openAICompatible,
        iconStyle: AIIconStyle = .clay3D,
        openAIBaseURL: String = AIProvider.openAICompatible.defaultBaseURL,
        openAIKey: String = "",
        openAIModel: String = AIProvider.openAICompatible.defaultModel,
        geminiBaseURL: String = AIProvider.gemini.defaultBaseURL,
        geminiKey: String = "",
        geminiModel: String = AIProvider.gemini.defaultModel
    ) {
        self.provider = provider
        self.iconStyle = iconStyle
        self.openAIBaseURL = openAIBaseURL
        self.openAIKey = openAIKey
        self.openAIModel = openAIModel
        self.geminiBaseURL = geminiBaseURL
        self.geminiKey = geminiKey
        self.geminiModel = geminiModel
    }

    public var activeKey: String {
        switch provider {
        case .openAICompatible: return openAIKey.trimmingCharacters(in: .whitespacesAndNewlines)
        case .gemini: return geminiKey.trimmingCharacters(in: .whitespacesAndNewlines)
        }
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.provider = try c.decodeIfPresent(AIProvider.self, forKey: .provider) ?? .openAICompatible
        self.iconStyle = try c.decodeIfPresent(AIIconStyle.self, forKey: .iconStyle) ?? .clay3D
        self.openAIBaseURL = try c.decodeIfPresent(String.self, forKey: .openAIBaseURL) ?? AIProvider.openAICompatible.defaultBaseURL
        self.openAIKey = try c.decodeIfPresent(String.self, forKey: .openAIKey) ?? ""
        self.openAIModel = try c.decodeIfPresent(String.self, forKey: .openAIModel) ?? AIProvider.openAICompatible.defaultModel
        self.geminiBaseURL = try c.decodeIfPresent(String.self, forKey: .geminiBaseURL) ?? AIProvider.gemini.defaultBaseURL
        self.geminiKey = try c.decodeIfPresent(String.self, forKey: .geminiKey) ?? ""
        self.geminiModel = try c.decodeIfPresent(String.self, forKey: .geminiModel) ?? AIProvider.gemini.defaultModel
    }
}

public struct ColorPalette: Identifiable, Equatable, Sendable {
    public let id: String
    public let name: String
    public let startHex: UInt32
    public let endHex: UInt32

    public init(id: String, name: String, startHex: UInt32, endHex: UInt32) {
        self.id = id
        self.name = name
        self.startHex = startHex
        self.endHex = endHex
    }

    public static let presets: [ColorPalette] = [
        ColorPalette(id: "ocean", name: "深海蓝", startHex: 0x2563EB, endHex: 0x06B6D4),
        ColorPalette(id: "sunset", name: "活力橙", startHex: 0xEA580C, endHex: 0xF59E0B),
        ColorPalette(id: "emerald", name: "翡翠绿", startHex: 0x059669, endHex: 0x10B981),
        ColorPalette(id: "violet", name: "极光紫", startHex: 0x7C3AED, endHex: 0xEC4899),
        ColorPalette(id: "crimson", name: "珊瑚红", startHex: 0xDC2626, endHex: 0xFB7185),
        ColorPalette(id: "indigo", name: "星夜靛", startHex: 0x3730A3, endHex: 0x6366F1),
        ColorPalette(id: "teal", name: "青松色", startHex: 0x0F766E, endHex: 0x14B8A6),
        ColorPalette(id: "slate", name: "石墨黑", startHex: 0x1E293B, endHex: 0x475569)
    ]
}

public enum IconShape: String, CaseIterable, Identifiable, Sendable {
    case fullSquare = "square"
    case rounded = "rounded"

    public var id: String { rawValue }

    public var title: String {
        switch self {
        case .fullSquare: return "满幅方形（推荐群头像）"
        case .rounded: return "圆角透明底"
        }
    }
}

public struct SymbolPreset: Identifiable, Sendable {
    public let symbol: String
    public let label: String
    public var id: String { symbol }

    public static let common: [SymbolPreset] = [
        SymbolPreset(symbol: "flame.fill", label: "冲刺/活动"),
        SymbolPreset(symbol: "terminal.fill", label: "研发/技术"),
        SymbolPreset(symbol: "paperplane.fill", label: "发布/交付"),
        SymbolPreset(symbol: "sparkles", label: "AI/创意"),
        SymbolPreset(symbol: "paintbrush.pointed.fill", label: "设计/视觉"),
        SymbolPreset(symbol: "lightbulb.fill", label: "产品/需求"),
        SymbolPreset(symbol: "chart.bar.fill", label: "数据/增长"),
        SymbolPreset(symbol: "bolt.fill", label: "告警/应急"),
        SymbolPreset(symbol: "checkmark.shield.fill", label: "质量/安全"),
        SymbolPreset(symbol: "briefcase.fill", label: "商务/管理"),
        SymbolPreset(symbol: "cup.and.saucer.fill", label: "闲聊/生活"),
        SymbolPreset(symbol: "bubble.left.and.bubble.right.fill", label: "通用沟通")
    ]
}

public struct IconDesign {
    public var groupName: String
    public var localStyle: LocalVisualStyle
    public var symbolName: String
    public var showText: Bool
    public var customDisplayText: String
    public var palette: ColorPalette
    public var shape: IconShape
    public var backgroundImage: NSImage?
    public var overlayOpacity: Double

    public init(
        groupName: String = "",
        localStyle: LocalVisualStyle = .tactile3D,
        symbolName: String = "bubble.left.and.bubble.right.fill",
        showText: Bool = false,
        customDisplayText: String = "",
        palette: ColorPalette = ColorPalette.presets[0],
        shape: IconShape = .fullSquare,
        backgroundImage: NSImage? = nil,
        overlayOpacity: Double = 0.35
    ) {
        self.groupName = groupName
        self.localStyle = localStyle
        self.symbolName = symbolName
        self.showText = showText
        self.customDisplayText = customDisplayText
        self.palette = palette
        self.shape = shape
        self.backgroundImage = backgroundImage
        self.overlayOpacity = overlayOpacity
    }
}
