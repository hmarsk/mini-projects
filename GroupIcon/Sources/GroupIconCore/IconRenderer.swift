import AppKit
import Foundation

public enum IconRenderer {
    public static let canvasSize: Int = 512

    public static func renderImage(for design: IconDesign) -> NSImage {
        guard let rep = renderBitmap(for: design) else {
            return NSImage(size: NSSize(width: canvasSize, height: canvasSize))
        }
        let image = NSImage(size: NSSize(width: canvasSize, height: canvasSize))
        image.addRepresentation(rep)
        return image
    }

    public static func renderPNGData(for design: IconDesign) -> Data? {
        guard let rep = renderBitmap(for: design) else { return nil }
        return rep.representation(using: .png, properties: [:])
    }

    public static func renderBitmap(for design: IconDesign) -> NSBitmapImageRep? {
        let size = CGFloat(canvasSize)
        guard let rep = NSBitmapImageRep(
            bitmapDataPlanes: nil,
            pixelsWide: canvasSize,
            pixelsHigh: canvasSize,
            bitsPerSample: 8,
            samplesPerPixel: 4,
            hasAlpha: true,
            isPlanar: false,
            colorSpaceName: .deviceRGB,
            bytesPerRow: 0,
            bitsPerPixel: 0
        ) else {
            return nil
        }
        rep.size = NSSize(width: size, height: size)

        NSGraphicsContext.saveGraphicsState()
        defer { NSGraphicsContext.restoreGraphicsState() }

        guard let context = NSGraphicsContext(bitmapImageRep: rep) else { return nil }
        NSGraphicsContext.current = context
        let cg = context.cgContext

        let fullRect = NSRect(x: 0, y: 0, width: size, height: size)

        // 1. Clip shape (Full square or rounded squircle)
        let clipPath: NSBezierPath
        switch design.shape {
        case .fullSquare:
            clipPath = NSBezierPath(rect: fullRect)
        case .rounded:
            let radius = size * 0.22
            clipPath = NSBezierPath(roundedRect: fullRect, xRadius: radius, yRadius: radius)
        }
        clipPath.addClip()

        // 2. Background: AI image (aspect-fill + dark scrim) OR vibrant gradient + subtle rings
        if let bgImage = design.backgroundImage {
            drawAspectFill(image: bgImage, in: fullRect)
            let alpha = min(max(design.overlayOpacity, 0.0), 0.85)
            NSColor.black.withAlphaComponent(alpha).setFill()
            fullRect.fill()
        } else {
            let startColor = colorFromHex(design.palette.startHex)
            let endColor = colorFromHex(design.palette.endHex)
            if let gradient = NSGradient(starting: startColor, ending: endColor) {
                gradient.draw(in: fullRect, angle: -45)
            } else {
                startColor.setFill()
                fullRect.fill()
            }
            drawSubtleDecorations(cg: cg, size: size)
        }

        // 3. Resolve display lines & optional top-centered emoji badge
        let rawDisplay = design.customDisplayText.trimmingCharacters(in: .whitespacesAndNewlines)
        let coreText = rawDisplay.isEmpty ? NameExtractor.extractCoreText(from: design.groupName) : rawDisplay
        let lines = NameExtractor.layoutLines(for: coreText)
        let emoji = design.badgeEmoji.trimmingCharacters(in: .whitespacesAndNewlines)
        let shouldDrawEmoji = design.showEmoji && !emoji.isEmpty

        // AppKit origin (0,0) is bottom-left: larger Y is closer to the top
        if shouldDrawEmoji {
            let emojiFont = NSFont.systemFont(ofSize: 76)
            let emojiAttrs: [NSAttributedString.Key: Any] = [.font: emojiFont]
            let emojiSize = (emoji as NSString).size(withAttributes: emojiAttrs)
            let pillWidth = max(emojiSize.width + 36, 112)
            let pillHeight: CGFloat = 92
            let pillRect = NSRect(
                x: (size - pillWidth) / 2,
                y: size - pillHeight - 38,
                width: pillWidth,
                height: pillHeight
            )
            let pillPath = NSBezierPath(roundedRect: pillRect, xRadius: pillHeight / 2, yRadius: pillHeight / 2)
            NSColor.white.withAlphaComponent(0.18).setFill()
            pillPath.fill()

            let emojiPoint = NSPoint(
                x: (size - emojiSize.width) / 2,
                y: pillRect.minY + (pillHeight - emojiSize.height) / 2
            )
            (emoji as NSString).draw(at: emojiPoint, withAttributes: emojiAttrs)
        }

        // 4. Draw crisp bold core text
        let maxLineChars = lines.map { $0.count }.max() ?? 2
        let fontSize = optimalFontSize(lineCount: lines.count, maxCharsInLine: maxLineChars, hasEmoji: shouldDrawEmoji)
        let font = NSFont.systemFont(ofSize: fontSize, weight: .heavy)

        let shadow = NSShadow()
        shadow.shadowColor = NSColor.black.withAlphaComponent(0.32)
        shadow.shadowBlurRadius = 10
        shadow.shadowOffset = NSSize(width: 0, height: -3)

        let textAttrs: [NSAttributedString.Key: Any] = [
            .font: font,
            .foregroundColor: NSColor.white,
            .shadow: shadow,
            .kern: lines.count == 2 && maxLineChars == 2 ? 6.0 : 2.0
        ]

        let lineSizes = lines.map { ($0 as NSString).size(withAttributes: textAttrs) }
        let lineSpacing: CGFloat = lines.count > 1 ? -8 : 0
        let totalHeight = lineSizes.map(\.height).reduce(0, +) + CGFloat(max(0, lines.count - 1)) * lineSpacing

        let verticalCenterY: CGFloat = shouldDrawEmoji ? (size * 0.39) : (size * 0.50)
        var currentTopY = verticalCenterY + totalHeight / 2

        for (idx, line) in lines.enumerated() {
            let lSize = lineSizes[idx]
            let drawY = currentTopY - lSize.height
            let drawX = (size - lSize.width) / 2
            (line as NSString).draw(at: NSPoint(x: drawX, y: drawY), withAttributes: textAttrs)
            currentTopY = drawY - lineSpacing
        }

        return rep
    }

    private static func optimalFontSize(lineCount: Int, maxCharsInLine: Int, hasEmoji: Bool) -> CGFloat {
        if lineCount == 1 {
            switch maxCharsInLine {
            case 1: return hasEmoji ? 210 : 250
            case 2: return hasEmoji ? 168 : 196
            default: return hasEmoji ? 126 : 142
            }
        } else {
            switch maxCharsInLine {
            case 1...2: return hasEmoji ? 142 : 168
            default: return hasEmoji ? 112 : 128
            }
        }
    }

    private static func drawAspectFill(image: NSImage, in targetRect: NSRect) {
        let imgSize = image.size
        guard imgSize.width > 0, imgSize.height > 0 else { return }
        let scale = max(targetRect.width / imgSize.width, targetRect.height / imgSize.height)
        let scaledW = imgSize.width * scale
        let scaledH = imgSize.height * scale
        let drawRect = NSRect(
            x: targetRect.minX + (targetRect.width - scaledW) / 2,
            y: targetRect.minY + (targetRect.height - scaledH) / 2,
            width: scaledW,
            height: scaledH
        )
        image.draw(in: drawRect, from: .zero, operation: .sourceOver, fraction: 1.0)
    }

    private static func drawSubtleDecorations(cg: CGContext, size: CGFloat) {
        cg.saveGState()
        cg.setFillColor(NSColor.white.withAlphaComponent(0.08).cgColor)
        cg.fillEllipse(in: CGRect(x: -size * 0.18, y: size * 0.58, width: size * 0.65, height: size * 0.65))
        cg.setFillColor(NSColor.black.withAlphaComponent(0.08).cgColor)
        cg.fillEllipse(in: CGRect(x: size * 0.52, y: -size * 0.22, width: size * 0.72, height: size * 0.72))
        cg.restoreGState()
    }

    private static func colorFromHex(_ hex: UInt32) -> NSColor {
        let r = CGFloat((hex >> 16) & 0xFF) / 255.0
        let g = CGFloat((hex >> 8) & 0xFF) / 255.0
        let b = CGFloat(hex & 0xFF) / 255.0
        return NSColor(srgbRed: r, green: g, blue: b, alpha: 1.0)
    }
}
