import Foundation

public enum NameExtractor {
    private static let noiseSuffixes = [
        "专项沟通群", "项目沟通群", "技术交流群", "需求讨论群", "工作沟通群",
        "沟通群", "项目群", "讨论组", "讨论群", "交流群", "工作群",
        "专项群", "通知群", "内部群", "客户群", "对接群", "协作群",
        "服务群", "反馈群", "临时群", "大群", "小群", "群聊", "群"
    ]

    private static let symbolRules: [(keywords: [String], symbol: String)] = [
        (["紧急", "告警", "故障", "应急", "值班", "抢修", "oncall"], "bolt.fill"),
        (["大促", "双11", "618", "增长", "冲刺", "爆款", "营销", "活动"], "flame.fill"),
        (["发布", "发版", "上线", "交付", "启动", "先锋", "出海"], "paperplane.fill"),
        (["研发", "技术", "代码", "前端", "后端", "客户端", "架构", "接口", "联调", "bug"], "terminal.fill"),
        (["ai", "大模型", "agent", "智能", "算法", "算力", "探索"], "sparkles"),
        (["设计", "ui", "ux", "视觉", "品牌", "插画", "美术"], "paintbrush.pointed.fill"),
        (["产品", "需求", "评审", "规划", "脑暴", "体验"], "lightbulb.fill"),
        (["数据", "报表", "看板", "分析", "bi", "埋点"], "chart.bar.fill"),
        (["测试", "qa", "验收", "质量", "安全", "风控"], "checkmark.shield.fill"),
        (["财务", "报销", "法务", "合同", "采购", "预算", "商务", "客户"], "briefcase.fill"),
        (["下午茶", "咖啡", "摸鱼", "闲聊", "吃喝", "约饭", "福利", "团建"], "cup.and.saucer.fill")
    ]

    /// Matches a macOS native SF Symbol name based on the group chat semantics.
    public static func matchSymbol(for rawName: String) -> String {
        let lower = rawName.lowercased()
        for rule in symbolRules {
            if rule.keywords.contains(where: { lower.contains($0) }) {
                return rule.symbol
            }
        }
        return "bubble.left.and.bubble.right.fill"
    }

    /// Extracts concise 2~4 core characters when optional text display is enabled.
    public static func extractCoreText(from rawName: String) -> String {
        var text = rawName.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return "群聊" }

        if let regex = try? NSRegularExpression(pattern: "^(\\s*[\\[【\\(（][^\\]】\\)）]{1,6}[\\]】\\)）]\\s*)+") {
            let range = NSRange(text.startIndex..., in: text)
            let stripped = regex.stringByReplacingMatches(in: text, range: range, withTemplate: "")
                .trimmingCharacters(in: .whitespacesAndNewlines)
            if !stripped.isEmpty {
                text = stripped
            }
        }

        for suffix in noiseSuffixes {
            if text.count > suffix.count, text.hasSuffix(suffix) {
                text = String(text.dropLast(suffix.count)).trimmingCharacters(in: .whitespacesAndNewlines)
                break
            }
        }

        let cleanedScalars = text.unicodeScalars.filter { scalar in
            CharacterSet.alphanumerics.contains(scalar) || isCJK(scalar)
        }
        let cleaned = String(String.UnicodeScalarView(cleanedScalars))
        let candidate = cleaned.isEmpty ? text : cleaned
        return String(Array(candidate).prefix(4))
    }

    public static func layoutLines(for text: String) -> [String] {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return ["群聊"] }

        if trimmed.contains("/") {
            let parts = trimmed.split(separator: "/", maxSplits: 1).map(String.init)
            if parts.count == 2 { return parts }
        }

        let chars = Array(trimmed)
        switch chars.count {
        case 1...3:
            return [trimmed]
        case 4:
            return [String(chars[0...1]), String(chars[2...3])]
        default:
            let limited = Array(chars.prefix(6))
            let mid = (limited.count + 1) / 2
            return [String(limited[0..<mid]), String(limited[mid..<limited.count])]
        }
    }

    public static func suggestedPalette(for rawName: String) -> ColorPalette {
        let trimmed = rawName.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return ColorPalette.presets[0] }
        let sum = trimmed.unicodeScalars.reduce(0) { ($0 &* 31) &+ Int($1.value) }
        let idx = abs(sum) % ColorPalette.presets.count
        return ColorPalette.presets[idx]
    }

    private static func isCJK(_ scalar: UnicodeScalar) -> Bool {
        switch scalar.value {
        case 0x4E00...0x9FFF, 0x3400...0x4DBF, 0xF900...0xFAFF:
            return true
        default:
            return false
        }
    }
}
