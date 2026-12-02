import AppKit
import Foundation

public enum AIBackgroundError: LocalizedError, Equatable {
    case missingAPIKey
    case invalidEndpoint
    case httpError(Int, String)
    case emptyImageResponse
    case invalidImageData

    public var errorDescription: String? {
        switch self {
        case .missingAPIKey:
            return "请先在「AI 背景设置」中填写 API Key"
        case .invalidEndpoint:
            return "API Base URL 格式无效"
        case .httpError(let code, let detail):
            return detail.isEmpty ? "接口返回 HTTP \(code)" : "HTTP \(code): \(detail)"
        case .emptyImageResponse:
            return "接口未返回图像数据，请检查模型名称是否支持生图"
        case .invalidImageData:
            return "无法解码返回的图像数据"
        }
    }
}

public enum AIBackgroundClient {
    public static func buildPrompt(for groupName: String, style: AIIconStyle = .clay3D) -> String {
        let subject = groupName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? "team collaboration" : groupName
        let stylePrompt: String
        switch style {
        case .clay3D:
            stylePrompt = "macOS Big Sur style 3D tactile icon, single cute glossy 3D object centered on a smooth vibrant gradient backdrop, soft studio lighting, C4D Octane render aesthetic, high contrast silhouette"
        case .flatVector:
            stylePrompt = "Minimalist geometric flat vector app icon, single bold clean symbol centered on a solid vibrant background, Apple Shortcuts icon aesthetic, crisp edges, high contrast"
        case .glassmorphism:
            stylePrompt = "Modern frosted glassmorphism app icon, translucent colorful 3D glass emblem centered on a rich gradient background, soft refraction highlights"
        }
        return "\(stylePrompt), representing the concept of '\(subject)'. Full-bleed square icon composition, strictly NO text, NO letters, NO characters, NO numbers, NO watermarks."
    }

    public static func generateBackground(
        groupName: String,
        settings: AISettings,
        session: URLSession? = nil
    ) async throws -> NSImage {
        let activeSession = session ?? defaultSession
        let prompt = buildPrompt(for: groupName, style: settings.iconStyle)

        let imageData: Data
        switch settings.provider {
        case .openAICompatible:
            imageData = try await fetchOpenAICompatible(prompt: prompt, settings: settings, session: activeSession)
        case .gemini:
            imageData = try await fetchGemini(prompt: prompt, settings: settings, session: activeSession)
        }

        guard let image = NSImage(data: imageData) else {
            throw AIBackgroundError.invalidImageData
        }
        return image
    }

    // MARK: - OpenAI Compatible (/v1/images/generations)

    public static func resolveOpenAIEndpoint(_ rawBase: String) -> URL? {
        var trimmed = rawBase.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty { trimmed = AIProvider.openAICompatible.defaultBaseURL }
        while trimmed.hasSuffix("/") { trimmed.removeLast() }

        let full: String
        if trimmed.hasSuffix("/images/generations") {
            full = trimmed
        } else if trimmed.hasSuffix("/v1") {
            full = "\(trimmed)/images/generations"
        } else {
            full = "\(trimmed)/v1/images/generations"
        }
        guard let url = URL(string: full), url.host != nil else { return nil }
        return url
    }

    public static func fetchOpenAICompatible(
        prompt: String,
        settings: AISettings,
        session: URLSession
    ) async throws -> Data {
        let key = settings.openAIKey.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !key.isEmpty else { throw AIBackgroundError.missingAPIKey }
        guard let url = resolveOpenAIEndpoint(settings.openAIBaseURL) else {
            throw AIBackgroundError.invalidEndpoint
        }

        let model = settings.openAIModel.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            ? AIProvider.openAICompatible.defaultModel
            : settings.openAIModel.trimmingCharacters(in: .whitespacesAndNewlines)

        let payload: [String: Any] = [
            "model": model,
            "prompt": prompt,
            "n": 1,
            "size": "1024x1024"
        ]

        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.setValue("Bearer \(key)", forHTTPHeaderField: "Authorization")
        req.httpBody = try JSONSerialization.data(withJSONObject: payload)

        let (data, response) = try await session.data(for: req)
        try validateHTTP(response: response, data: data)

        guard let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let list = root["data"] as? [[String: Any]],
              let first = list.first else {
            throw AIBackgroundError.emptyImageResponse
        }

        if let b64 = first["b64_json"] as? String,
           let decoded = decodeBase64Image(b64) {
            return decoded
        }

        if let imageURLStr = first["url"] as? String,
           let imageURL = URL(string: imageURLStr) {
            let (imgBytes, imgResp) = try await session.data(from: imageURL)
            try validateHTTP(response: imgResp, data: imgBytes)
            return imgBytes
        }

        throw AIBackgroundError.emptyImageResponse
    }

    // MARK: - Google Gemini (generateContent & Imagen predict)

    public static func fetchGemini(
        prompt: String,
        settings: AISettings,
        session: URLSession
    ) async throws -> Data {
        let key = settings.geminiKey.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !key.isEmpty else { throw AIBackgroundError.missingAPIKey }

        var base = settings.geminiBaseURL.trimmingCharacters(in: .whitespacesAndNewlines)
        if base.isEmpty { base = AIProvider.gemini.defaultBaseURL }
        while base.hasSuffix("/") { base.removeLast() }

        let model = settings.geminiModel.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            ? AIProvider.gemini.defaultModel
            : settings.geminiModel.trimmingCharacters(in: .whitespacesAndNewlines)

        let isImagen = model.lowercased().contains("imagen")
        let action = isImagen ? "predict" : "generateContent"
        let endpointStr = "\(base)/v1beta/models/\(model):\(action)?key=\(key)"

        guard let url = URL(string: endpointStr), url.host != nil else {
            throw AIBackgroundError.invalidEndpoint
        }

        let payload: [String: Any]
        if isImagen {
            payload = [
                "instances": [["prompt": prompt]],
                "parameters": ["sampleCount": 1, "aspectRatio": "1:1"]
            ]
        } else {
            payload = [
                "contents": [
                    ["parts": [["text": prompt]]]
                ],
                "generationConfig": [
                    "responseModalities": ["TEXT", "IMAGE"]
                ]
            ]
        }

        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = try JSONSerialization.data(withJSONObject: payload)

        let (data, response) = try await session.data(for: req)
        try validateHTTP(response: response, data: data)

        guard let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            throw AIBackgroundError.emptyImageResponse
        }

        // 1. Parse Imagen predictions[].bytesBase64Encoded
        if let predictions = root["predictions"] as? [[String: Any]],
           let first = predictions.first,
           let b64 = first["bytesBase64Encoded"] as? String,
           let decoded = decodeBase64Image(b64) {
            return decoded
        }

        // 2. Parse Gemini generateContent candidates[].content.parts[].inlineData.data
        if let candidates = root["candidates"] as? [[String: Any]] {
            for candidate in candidates {
                if let content = candidate["content"] as? [String: Any],
                   let parts = content["parts"] as? [[String: Any]] {
                    for part in parts {
                        let inline = (part["inlineData"] as? [String: Any]) ?? (part["inline_data"] as? [String: Any])
                        if let b64 = inline?["data"] as? String,
                           let decoded = decodeBase64Image(b64) {
                            return decoded
                        }
                    }
                }
            }
        }

        throw AIBackgroundError.emptyImageResponse
    }

    // MARK: - Helpers

    private static let defaultSession: URLSession = {
        let config = URLSessionConfiguration.ephemeral
        config.timeoutIntervalForRequest = 45
        config.timeoutIntervalForResource = 60
        return URLSession(configuration: config)
    }()

    private static func decodeBase64Image(_ raw: String) -> Data? {
        let cleaned: String
        if let commaIdx = raw.firstIndex(of: ","), raw[..<commaIdx].contains("base64") {
            cleaned = String(raw[raw.index(after: commaIdx)...])
        } else {
            cleaned = raw
        }
        return Data(base64Encoded: cleaned, options: .ignoreUnknownCharacters)
    }

    private static func validateHTTP(response: URLResponse, data: Data) throws {
        guard let http = response as? HTTPURLResponse, !(200...299).contains(http.statusCode) else {
            return
        }
        var detail = ""
        if let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
           let errObj = json["error"] as? [String: Any],
           let msg = errObj["message"] as? String {
            detail = String(msg.prefix(80))
        }
        throw AIBackgroundError.httpError(http.statusCode, detail)
    }
}
