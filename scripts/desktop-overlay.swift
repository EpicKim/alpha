// swift scripts/desktop-overlay.swift
// Computer-use indicator: a soft gradient that flows around the window the agent is
// driving. The panel ignores mouse events and never becomes key, so click hit-testing
// and keyboard focus stay with the controlled app, and the per-window capture of that
// window never includes it.
// Reads lines on stdin: frame <x> <y> <width> <height> in Quartz global points.
// EOF fades out and exits.
import AppKit

let padding: CGFloat = 42

final class Panel: NSWindow {
    override var canBecomeKey: Bool { false }
    override var canBecomeMain: Bool { false }
}

final class GlowView: NSView {
    private let glow = CAGradientLayer()
    private let mask = CALayer()

    func configure() {
        wantsLayer = true
        glow.type = .conic
        glow.startPoint = CGPoint(x: 0.5, y: 0.5)
        glow.endPoint = CGPoint(x: 0.5, y: 1)
        let stops = [(0.54, 0.78, 1.0, 0.94), (0.42, 0.52, 1.0, 0.52),
                     (0.48, 0.42, 0.91, 0.15), (0.87, 0.65, 1.0, 0.90),
                     (0.66, 0.49, 0.98, 0.55), (0.40, 0.60, 1.0, 0.18)]
        let palette = stops.map { NSColor(srgbRed: $0.0, green: $0.1, blue: $0.2, alpha: $0.3).cgColor }
        let phases = (0...palette.count).map { phase in
            (0...palette.count).map { palette[($0 + phase) % palette.count] }
        }
        glow.colors = phases[0]
        glow.mask = mask
        layer?.addSublayer(glow)
        if !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion {
            let flow = CAKeyframeAnimation(keyPath: "colors")
            flow.values = phases
            flow.duration = 9
            flow.repeatCount = .infinity
            glow.add(flow, forKey: "flow")
        }
        needsLayout = true
    }

    override func layout() {
        super.layout()
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        glow.frame = bounds
        // Stretch the straight edges of a small alpha mask. Its corners and the
        // falloff across each edge stay the same size on every window.
        if mask.contents == nil {
            // Keep the mask at two pixels per point, including after display changes.
            let scale = 2
            let side = 112
            let pixels = side * scale
            if let context = CGContext(data: nil, width: pixels, height: pixels,
                                       bitsPerComponent: 8, bytesPerRow: pixels * 4,
                                       space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) {
                context.scaleBy(x: CGFloat(scale), y: CGFloat(scale))
                let tile = CGRect(x: 0, y: 0, width: side, height: side)
                let window = tile.insetBy(dx: padding, dy: padding)
                context.setBlendMode(.copy)
                for distance in stride(from: 32, through: -8, by: -0.5) {
                    let rect = window.insetBy(dx: -distance, dy: -distance)
                    let radius = max(1, 12 + distance)
                    let spread = distance >= 0 ? 11.0 : 3.0
                    context.setFillColor(gray: 1, alpha: exp(-0.5 * pow(distance / spread, 2)))
                    context.addPath(CGPath(roundedRect: rect, cornerWidth: radius, cornerHeight: radius, transform: nil))
                    context.fillPath()
                }
                context.setBlendMode(.clear)
                context.addPath(CGPath(roundedRect: window.insetBy(dx: 8, dy: 8), cornerWidth: 4, cornerHeight: 4, transform: nil))
                context.fillPath()
                mask.contentsScale = CGFloat(scale)
                mask.contents = context.makeImage()
                let cap = padding + 12
                let edge = cap / CGFloat(side)
                mask.contentsCenter = CGRect(x: edge, y: edge, width: 1 - 2 * edge, height: 1 - 2 * edge)
            }
        }
        mask.frame = glow.bounds
        CATransaction.commit()
    }
}

let app = NSApplication.shared
app.setActivationPolicy(.accessory)
var panel: Panel?
var closing = false

// Quartz global points count y from the top of the main display, AppKit from the
// bottom of it, so a window frame from the capture helper has to be flipped here.
func appKitRect(_ quartz: CGRect) -> NSRect {
    let height = CGDisplayBounds(CGMainDisplayID()).height
    return NSRect(x: quartz.minX, y: height - quartz.maxY, width: quartz.width, height: quartz.height)
}

func show(_ quartz: CGRect) {
    guard !closing else { return }
    let frame = appKitRect(quartz).insetBy(dx: -padding, dy: -padding)
    if let panel {
        if panel.frame != frame { panel.setFrame(frame, display: true) }
        return
    }
    let created = Panel(contentRect: frame, styleMask: .borderless, backing: .buffered, defer: false)
    created.isOpaque = false
    created.backgroundColor = .clear
    created.hasShadow = false
    created.ignoresMouseEvents = true
    created.level = .screenSaver
    created.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary, .ignoresCycle]
    created.isReleasedWhenClosed = false
    created.alphaValue = 0
    let view = GlowView(frame: NSRect(origin: .zero, size: frame.size))
    view.autoresizingMask = [.width, .height]
    view.configure()
    created.contentView = view
    created.orderFrontRegardless()
    panel = created
    NSAnimationContext.runAnimationGroup { context in
        context.duration = 0.35
        created.animator().alphaValue = 1
    }
}

func finish() {
    guard !closing else { return }
    closing = true
    guard let panel else { exit(0) }
    NSAnimationContext.runAnimationGroup({ context in
        context.duration = 0.3
        panel.animator().alphaValue = 0
    }, completionHandler: { exit(0) })
}

func handle(_ line: String) {
    if line == "quit" {
        finish()
        return
    }
    let words = line.split(separator: " ")
    guard words.first == "frame", words.count == 5,
          let x = Double(words[1]), let y = Double(words[2]),
          let width = Double(words[3]), let height = Double(words[4]),
          x.isFinite, y.isFinite, width.isFinite, height.isFinite,
          width > 0, height > 0 else { return }
    show(CGRect(x: x, y: y, width: width, height: height))
}

Thread.detachNewThread {
    while let line = readLine(strippingNewline: true) {
        DispatchQueue.main.async { handle(line) }
    }
    DispatchQueue.main.async { finish() }
}
app.run()
