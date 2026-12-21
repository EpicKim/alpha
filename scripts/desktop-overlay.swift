// Computer-use indicator: a soft gradient that flows around the window the agent is
// driving. The panel ignores mouse events and never becomes key, so click hit-testing
// and keyboard focus stay with the controlled app, and the per-window capture of that
// window never includes it.
// Reads lines on stdin: track <pid> <windowID>.
// EOF fades out and exits.
import AppKit

let padding: CGFloat = 42

final class Panel: NSPanel {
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
// The indicator may order its panel but must never activate its own process.
app.setActivationPolicy(.prohibited)

// WindowServer stacking includes click-through windows. Ask AppKit which
// window would receive mouseDown, without moving the pointer or sending input.
let args = CommandLine.arguments
if args.dropFirst().first == "--hit-test" {
    guard args.count == 5, let pid = pid_t(args[2]),
          let x = Double(args[3]), let y = Double(args[4]), x.isFinite, y.isFinite,
          NSWorkspace.shared.frontmostApplication?.processIdentifier == pid else { exit(1) }
    let point = NSPoint(x: x, y: CGDisplayBounds(CGMainDisplayID()).height - y)
    let hit = NSWindow.windowNumber(at: point, belowWindowWithWindowNumber: 0)
    print(hit)
    exit(0)
}

var panel: Panel?
var closing = false
var visibilityCheck: Timer?
var target: (pid: pid_t, id: CGWindowID)?
// AXWindowMoved is delivered at the end of a drag. Subscribe to the WindowServer
// geometry changes for this one window to receive the intermediate positions.
private typealias WindowCallback = @convention(c) (UInt32, UnsafeRawPointer?, Int, UnsafeMutableRawPointer?) -> Void
@_silgen_name("CGSMainConnectionID") private func mainConnection() -> Int32
@_silgen_name("CGSRegisterNotifyProc") private func registerWindowEvent(_ callback: WindowCallback, _ event: UInt32, _ context: UnsafeMutableRawPointer?) -> Int32
@_silgen_name("CGSRequestNotificationsForWindows") private func watchWindows(_ connection: Int32, _ ids: UnsafePointer<CGWindowID>, _ count: Int32) -> Int32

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
        if panel.frame != frame { panel.setFrame(frame, display: false) }
        if !panel.isVisible { panel.orderFrontRegardless() }
        return
    }
    let created = Panel(contentRect: frame, styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
    created.animationBehavior = .none
    created.hidesOnDeactivate = false // The target app owns focus, never this panel.
    created.isOpaque = false
    created.backgroundColor = .clear
    created.hasShadow = false
    created.ignoresMouseEvents = true
    created.level = .screenSaver
    created.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary, .ignoresCycle]
    created.isReleasedWhenClosed = false
    created.alphaValue = 0
    // Keep the click-through indicator window for lifecycle and capture
    // coordination, but do not draw the purple frame around the user's app.
    let view = NSView(frame: NSRect(origin: .zero, size: frame.size))
    view.autoresizingMask = [.width, .height]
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
    visibilityCheck?.invalidate()
    guard let panel, panel.isVisible else { exit(0) }
    NSAnimationContext.runAnimationGroup({ context in
        context.duration = 0.3
        panel.animator().alphaValue = 0
    }, completionHandler: { exit(0) })
}

func refreshTarget() {
    guard let target, !closing else { return }
    guard NSWorkspace.shared.frontmostApplication?.processIdentifier == target.pid else {
        visibilityCheck?.invalidate()
        visibilityCheck = nil
        if let panel, panel.isVisible { panel.orderOut(nil) }
        return
    }
    // A sibling can cover the target without moving it. Dock animations can also
    // end without another geometry event. Reconcile while the target app is active.
    if visibilityCheck == nil {
        let timer = Timer(timeInterval: 0.25, repeats: true) { _ in refreshTarget() }
        RunLoop.main.add(timer, forMode: .common)
        visibilityCheck = timer
    }
    // WindowServer lists windows front to back, as in the capture helper.
    guard let rows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]],
          let row = rows.first(where: {
              $0[kCGWindowOwnerPID as String] as? pid_t == target.pid &&
              $0[kCGWindowLayer as String] as? Int == 0 &&
              ($0[kCGWindowAlpha as String] as? Double ?? 1) > 0
          }), row[kCGWindowNumber as String] as? CGWindowID == target.id,
          let bounds = row[kCGWindowBounds as String] as? NSDictionary,
          let rect = CGRect(dictionaryRepresentation: bounds), !rect.isEmpty else {
        if let panel, panel.isVisible { panel.orderOut(nil) }
        return
    }
    show(rect)
}

func handle(_ line: String) {
    if line == "quit" {
        finish()
        return
    }
    let words = line.split(separator: " ")
    guard words.first == "track", words.count == 3,
          let pid = pid_t(words[1]), let id = CGWindowID(words[2]) else { return }
    if target?.pid != pid || target?.id != id {
        var window = id
        target = (pid, id)
        guard watchWindows(mainConnection(), &window, 1) == 0 else {
            target = nil
            visibilityCheck?.invalidate()
            visibilityCheck = nil
            panel?.orderOut(nil)
            return
        }
    }
    refreshTarget()
}

// Close, move, resize, order, unhide and hide. The callback payload starts with
// the window ID. Drop queued events for an old target after a window switch.
private let windowChanged: WindowCallback = { _, payload, length, _ in
    guard let payload, length >= MemoryLayout<CGWindowID>.size else { return }
    let id = payload.loadUnaligned(as: CGWindowID.self)
    DispatchQueue.main.async {
        if target?.id == id { refreshTarget() }
    }
}
for event: UInt32 in [804, 806, 807, 808, 815, 816] {
    guard registerWindowEvent(windowChanged, event, nil) == 0 else { exit(1) }
}
let workspace = NSWorkspace.shared.notificationCenter
workspace.addObserver(forName: NSWorkspace.didDeactivateApplicationNotification, object: nil, queue: .main) { note in
    if let app = note.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication,
       app.processIdentifier == target?.pid { panel?.orderOut(nil) }
}
for notification in [NSWorkspace.didActivateApplicationNotification, NSWorkspace.didHideApplicationNotification,
                     NSWorkspace.didUnhideApplicationNotification, NSWorkspace.activeSpaceDidChangeNotification] {
    workspace.addObserver(forName: notification, object: nil, queue: .main) { _ in refreshTarget() }
}

Thread.detachNewThread {
    while let line = readLine(strippingNewline: true) {
        DispatchQueue.main.async { handle(line) }
    }
    DispatchQueue.main.async { finish() }
}
app.run()
