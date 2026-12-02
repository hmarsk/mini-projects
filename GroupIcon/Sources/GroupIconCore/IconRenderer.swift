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
        let cornerRadius: CGFloat = design.shape == .rounded ? (size * 0.225) : 0

        let clipPath = cornerRadius > 0
            ? NSBezierPath(roundedRect: fullRect, xRadius: cornerRadius, yRadius: cornerRadius)
            : NSBezierPath(rect: fullRect)
        clipPath.addClip()

        // Case A: AI Generated Icon
        if let bgImage = design.backgroundImage {
            drawAspectFill(image: bgImage, in: fullRect)
            if design.showText {
                let alpha = min(max(design.overlayOpacity, 0.0), 0.85)
                NSColor.black.withAlphaComponent(alpha).setFill()
                fullRect.fill()
                drawBottomOrCenterText(design: design, size: size, hasTopGraphic: false)
            }
            return rep
        }

        // Case B: Local Vector / 3D Tactile Icon
        let startColor = colorFromHex(design.palette.startHex)
        let endColor = colorFromHex(design.palette.endHex)

        switch design.localStyle {
        case .minimalVector:
            if let gradient = NSGradient(starting: startColor, ending: endColor) {
                gradient.draw(in: fullRect, angle: -45)
            } else {
                startColor.setFill()
                fullRect.fill()
            }
            drawMinimalAmbientGlow(cg: cg, size: size)

        case .tactile3D:
            drawTactile3DBackplate(
                cg: cg,
                fullRect: fullRect,
                size: size,
                startColor: startColor,
                endColor: endColor,
                showText: design.showText
            )
        }

        let symbolTrimmed = design.symbolName.trimmingCharacters(in: .whitespacesAndNewlines)
        let hasSymbol = !symbolTrimmed.isEmpty

        if hasSymbol {
            let symbolPointSize: CGFloat = design.showText ? 152 : (design.localStyle == .tactile3D ? 196 : 228)
            let centerY: CGFloat = design.showText ? (size * 0.62) : (size * 0.50)
            drawVectorSymbol(
                named: symbolTrimmed,
                pointSize: symbolPointSize,
                center: NSPoint(x: size / 2, y: centerY),
                is3D: design.localStyle == .tactile3D
            )
        }

        if design.showText {
            drawBottomOrCenterText(design: design, size: size, hasTopGraphic: hasSymbol)
        }

        return rep
    }

    // MARK: - Local 3D Tactile & Minimal Drawing

    private static func drawMinimalAmbientGlow(cg: CGContext, size: CGFloat) {
        cg.saveGState()
        cg.setFillColor(NSColor.white.withAlphaComponent(0.07).cgColor)
        cg.fillEllipse(in: CGRect(x: -size * 0.15, y: size * 0.56, width: size * 0.62, height: size * 0.62))
        cg.restoreGState()
    }

    private static func drawTactile3DBackplate(
        cg: CGContext,
        fullRect: NSRect,
        size: CGFloat,
        startColor: NSColor,
        endColor: NSColor,
        showText: Bool
    ) {
        // 1. Rich angled base gradient
        let deepEnd = endColor.blended(withFraction: 0.25, of: .black) ?? endColor
        let brightStart = startColor.blended(withFraction: 0.18, of: .white) ?? startColor
        if let bgGrad = NSGradient(starting: brightStart, ending: deepEnd) {
            bgGrad.draw(in: fullRect, angle: -55)
        }

        // 2. Top soft specular sheen (3D rounded cushion lighting)
        let topGlowRect = NSRect(x: -size * 0.1, y: size * 0.52, width: size * 1.2, height: size * 0.65)
        let topGlowPath = NSBezierPath(ovalIn: topGlowRect)
        if let sheen = NSGradient(
            starting: NSColor.white.withAlphaComponent(0.28),
            ending: NSColor.white.withAlphaComponent(0.0)
        ) {
            sheen.draw(in: topGlowPath, angle: -90)
        }

        // 3. Elevated frosted 3D pedestal disc behind the center icon
        let discDiameter: CGFloat = showText ? 236 : 332
        let discCenterY: CGFloat = showText ? (size * 0.62) : (size * 0.50)
        let discRect = NSRect(
            x: (size - discDiameter) / 2,
            y: discCenterY - discDiameter / 2,
            width: discDiameter,
            height: discDiameter
        )

        NSGraphicsContext.saveGraphicsState()
        let shadow = NSShadow()
        shadow.shadowColor = NSColor.black.withAlphaComponent(0.28)
        shadow.shadowBlurRadius = 26
        shadow.shadowOffset = NSSize(width: 0, height: -14)
        shadow.set()

        let discPath = NSBezierPath(ovalIn: discRect)
        NSColor.white.withAlphaComponent(0.16).setFill()
        discPath.fill()
        NSGraphicsContext.restoreGraphicsState()

        if let discGrad = NSGradient(
            starting: NSColor.white.withAlphaComponent(0.30),
            ending: NSColor.white.withAlphaComponent(0.08)
        ) {
            let discPath2 = NSBezierPath(ovalIn: discRect)
            discGrad.draw(in: discPath2, angle: -90)
            NSColor.white.withAlphaComponent(0.38).setStroke()
            discPath2.lineWidth = 3
            discPath2.stroke()
        }

        // 4. Subtle inner rim highlight
        let insetRect = fullRect.insetBy(dx: 3, dy: 3)
        let rimPath = NSBezierPath(rect: insetRect)
        NSColor.white.withAlphaComponent(0.14).setStroke()
        rimPath.lineWidth = 6
        rimPath.stroke()
    }

    private static func drawVectorSymbol(named symbolName: String, pointSize: CGFloat, center: NSPoint, is3D: Bool) {
        let baseSymbol = NSImage(systemSymbolName: symbolName, accessibilityDescription: nil)
            ?? NSImage(systemSymbolName: "bubble.left.and.bubble.right.fill", accessibilityDescription: nil)

        guard let symbol = baseSymbol else { return }

        let config = NSImage.SymbolConfiguration(pointSize: pointSize, weight: .bold)
            .applying(NSImage.SymbolConfiguration(paletteColors: [.white]))

        guard let configured = symbol.withSymbolConfiguration(config) else { return }
        let symSize = configured.size

        let drawRect = NSRect(
            x: center.x - symSize.width / 2,
            y: center.y - symSize.height / 2,
            width: symSize.width,
            height: symSize.height
        )

        NSGraphicsContext.saveGraphicsState()
        let shadow = NSShadow()
        shadow.shadowColor = NSColor.black.withAlphaComponent(is3D ? 0.34 : 0.20)
        shadow.shadowBlurRadius = is3D ? 20 : 12
        shadow.shadowOffset = NSSize(width: 0, height: is3D ? -10 : -5)
        shadow.set()

        configured.draw(in: drawRect, from: .zero, operation: .sourceOver, fraction: 1.0)
        NSGraphicsContext.restoreGraphicsState()
    }

    private static func drawBottomOrCenterText(design: IconDesign, size: CGFloat, hasTopGraphic: Bool) {
        let rawDisplay = design.customDisplayText.trimmingCharacters(in: .whitespacesAndNewlines)
        let coreText = rawDisplay.isEmpty ? NameExtractor.extractCoreText(from: design.groupName) : rawDisplay

        let shadow = NSShadow()
        shadow.shadowColor = NSColor.black.withAlphaComponent(0.36)
        shadow.shadowBlurRadius = 10
        shadow.shadowOffset = NSSize(width: 0, height: -3)

        if hasTopGraphic {
            // Single compact label strip near bottom
            let singleLine = coreText.replacingOccurrences(of: "/", with: " ")
            let fontSize: CGFloat = singleLine.count <= 4 ? 76 : 58
            let attrs: [NSAttributedString.Key: Any] = [
                .font: NSFont.systemFont(ofSize: fontSize, weight: .heavy),
                .foregroundColor: NSColor.white,
                .shadow: shadow,
                .kern: 2.0
            ]
            let textSize = (singleLine as NSString).size(withAttributes: attrs)
            let point = NSPoint(x: (size - textSize.width) / 2, y: size * 0.14)
            (singleLine as NSString).draw(at: point, withAttributes: attrs)
        } else {
            // Centered typography
            let lines = NameExtractor.layoutLines(for: coreText)
            let maxChars = lines.map(\.count).max() ?? 2
            let fontSize: CGFloat = lines.count == 1 ? (maxChars <= 2 ? 186 : 138) : (maxChars <= 2 ? 156 : 120)
            let attrs: [NSAttributedString.Key: Any] = [
                .font: NSFont.systemFont(ofSize: fontSize, weight: .heavy),
                .foregroundColor: NSColor.white,
                .shadow: shadow,
                .kern: 4.0
            ]
            let lineSizes = lines.map { ($0 as NSString).size(withAttributes: attrs) }
            let spacing: CGFloat = -6
            let totalH = lineSizes.map(\.height).reduce(0, +) + CGFloat(max(0, lines.count - 1)) * spacing
            var topY = size * 0.50 + totalH / 2
            for (idx, line) in lines.enumerated() {
                let lSize = lineSizes[idx]
                let y = topY - lSize.height
                let x = (size - lSize.width) / 2
                (line as NSString).draw(at: NSPoint(x: x, y: y), withAttributes: attrs)
                topY = y - spacing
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

    private static func colorFromHex(_ hex: UInt32) -> NSColor {
        let r = CGFloat((hex >> 16) & 0xFF) / 255.0
        let g = CGFloat((hex >> 8) & 0xFF) / 255.0
        let b = CGFloat(hex & 0xFF) / 255.0
        return NSColor(srgbRed: r, green: g, blue: b, alpha: 1.0)
    }
}
