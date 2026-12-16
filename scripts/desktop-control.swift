// Serial UTF-8 JSON lines on stdin and stdout, one process per turn.
// Requires macOS 14.2+ and a logged-in, unlocked GUI session.
//
// Observation model: every open/inspect/action reply carries one window PNG and the
// accessibility tree of the same window. Element indices are scoped to that reply;
// callers must re-observe after an action instead of reusing an older index.
// click/scroll/drag coordinates are PNG pixels from the image's top left.
// frame.x/y/width/height are Quartz global points (top-left origin), not Cocoa points.
// A frame is a short-lived observation, not a permission token. Calls are serialized
// by the caller; input is verified against the exact pixels the model saw.
import Foundation

struct Failure: Error {
    let code: String
    let message: String
    init(_ message: String, code: String = "failed") { self.code = code; self.message = message }
}
func writeError(_ error: Failure) {
    let payload = ["error": ["code": error.code, "message": error.message]]
    if var data = try? JSONSerialization.data(withJSONObject: payload) {
        data.append(0x0a)
        FileHandle.standardOutput.write(data)
    }
}

#if os(macOS)
import AppKit
import ApplicationServices
import Carbon.HIToolbox
import CryptoKit
import ImageIO
import ScreenCaptureKit
import UniformTypeIdentifiers

enum Action: String, Decodable {
    case apps, open, inspect, move, click, type, key, scroll, drag, set, paste
    var observes: Bool { self == .open || self == .inspect }
}
enum Direction: String, Decodable { case up, down, left, right }

enum Button: String, Decodable, CaseIterable {
    case left, right, middle, x1, x2
    var number: CGMouseButton {
        switch self {
        case .left: return .left
        case .right: return .right
        case .middle: return .center
        case .x1: return CGMouseButton(rawValue: 3)!
        case .x2: return CGMouseButton(rawValue: 4)!
        }
    }
    var events: (down: CGEventType, up: CGEventType, drag: CGEventType) {
        switch self {
        case .left: return (.leftMouseDown, .leftMouseUp, .leftMouseDragged)
        case .right: return (.rightMouseDown, .rightMouseUp, .rightMouseDragged)
        default: return (.otherMouseDown, .otherMouseUp, .otherMouseDragged)
        }
    }
}
enum Modifier: String, Decodable {
    case cmd, ctrl, alt, shift
    var flag: CGEventFlags {
        switch self {
        case .cmd: return .maskCommand
        case .ctrl: return .maskControl
        case .alt: return .maskAlternate
        case .shift: return .maskShift
        }
    }
}

struct Frame: Codable, Equatable {
    let app: String, pid: pid_t, windowId: CGWindowID
    let x, y, width, height: Double
    let pixelWidth, pixelHeight: Int
    var capturedAt: Int64 // Unix milliseconds, at start of capture
    let sha256: String
}
struct Target: Decodable { let key: String }
struct Previous: Decodable { let key: String, id: Int }
struct Request: Decodable {
    let action: Action
    let app: String?
    let frame: Frame?
    let target: Target?
    let x, y, toX, toY: Double?
    let text: String?
    let keySpec: String?
    let direction: Direction?
    let pages: Double?
    let count, holdMs: Int?
    let button: Button?
    let modifier: Modifier?
    let previous: [Previous]?

    enum CodingKeys: String, CodingKey {
        case action, app, frame, target, x, y, toX, toY, text, direction, pages, count, holdMs, button, modifier, previous
        case keySpec = "key"
    }
}
struct Element: Encodable { let id: Int, key: String, depth: Int, text: String }
struct AppInfo: Encodable { let bundleId, name: String; let active: Bool; let windows: Int }
struct Reply: Encodable {
    var frame: Frame? = nil
    var image: Data? = nil // JSONEncoder encodes Data as base64
    var elements: [Element]? = nil
    var truncated: Bool? = nil
    var apps: [AppInfo]? = nil
}

let stale = Failure("画面已变化或过期；请重新 inspect 并根据新图决定操作。", code: "stale_view")
let focus = Failure("不能确认目标窗口或控件正获得焦点；请关闭菜单/弹窗，前置目标窗口并重新 inspect。", code: "focus_changed")
let covered = Failure("目标被遮挡或不在可操作区域；请移开遮挡、露出窗口并重新 inspect。", code: "covered")
let axDenied = Failure("请在「系统设置 → 隐私与安全性 → 辅助功能」允许运行此脚本的终端或宿主，重启宿主后重试。", code: "ax_denied")
let screenDenied = Failure("请在「系统设置 → 隐私与安全性 → 屏幕与系统音频录制」允许终端或宿主，重启宿主后重试。", code: "screen_denied")
let retryAfterGrant = Failure("已请求系统权限。请在系统设置中允许后立即再次调用 computer_use；若系统要求，先重启 Alpha。本次未操作窗口。", code: "permissions_pending")

func nowMS() -> Int64 { Int64(Date().timeIntervalSince1970 * 1000) }
func fresh(_ f: Frame) throws {
    let now = nowMS()
    guard f.capturedAt <= now, f.capturedAt >= now - 60_000 else { throw stale }
}
func request(_ line: String) throws -> Request {
    guard line.utf8.count <= 1_048_576 else { throw Failure("请求过大；请勿回传 image。", code: "invalid_request") }
    let data = Data(line.utf8)
    guard let r = try? JSONDecoder().decode(Request.self, from: data) else {
        throw Failure("需要单个有效 JSON 请求和受支持的 action。", code: "invalid_request")
    }
    if let hold = r.holdMs {
        guard (1...3000).contains(hold), r.action == .key || (r.action == .click && (r.count ?? 1) == 1) else {
            throw Failure("长按仅支持单击或按键，时长应为 1 到 3000 毫秒。", code: "invalid_request")
        }
    }
    if (r.button != nil && ![.click, .drag].contains(r.action)) ||
        (r.modifier != nil && ![.click, .drag, .scroll].contains(r.action)) ||
        (r.count != nil && r.action != .click) {
        throw Failure("鼠标参数无效。", code: "invalid_request")
    }
    if r.action == .apps {
        guard r.app == nil && r.frame == nil else { throw Failure("apps 不接受 app 或 frame。", code: "invalid_request") }
        return r
    }
    guard let app = r.app, app.utf8.count <= 255, !app.isEmpty,
          app.range(of: "^[A-Za-z0-9_-]+(?:\\.[A-Za-z0-9_-]+)+\\z", options: .regularExpression) != nil
    else { throw Failure("需要目标应用的有效 bundle ID。", code: "invalid_request") }
    switch r.action {
    case .open:
        guard r.frame == nil, r.target == nil, r.x == nil, r.y == nil, r.text == nil, r.keySpec == nil else {
            throw Failure("open 只接受 app。", code: "invalid_request")
        }
    case .inspect:
        guard r.target == nil, r.x == nil, r.y == nil, r.text == nil, r.keySpec == nil else {
            throw Failure("inspect 只接受 app 和可选 frame。", code: "invalid_request")
        }
    case .click, .move:
        guard let f = r.frame, f.app == app, f.pid > 0, f.windowId != 0 else { throw Failure("输入必须原样附带该应用上次返回的 frame。", code: "invalid_request") }
        try fresh(f)
        if r.target == nil {
            guard let x = r.x, let y = r.y else { throw Failure("鼠标操作需要元素索引 target 或截图像素坐标 x、y。", code: "invalid_request") }
            guard x.isFinite, y.isFinite else { throw Failure("点击坐标无效。", code: "invalid_request") }
        }
        if let n = r.count, n < 1 || n > 3 { throw Failure("count 只能是 1、2 或 3。", code: "invalid_request") }
        if r.toX != nil || r.toY != nil || r.text != nil || r.keySpec != nil { throw Failure("click 参数无效。", code: "invalid_request") }
    case .type:
        guard let f = r.frame, f.app == app, f.pid > 0, f.windowId != 0 else { throw Failure("输入必须原样附带该应用上次返回的 frame。", code: "invalid_request") }
        try fresh(f)
        guard let t = r.text, !t.isEmpty, t.utf8.count <= 65_536, !t.utf8.contains(0) else {
            throw Failure("text 不能为空、含 NUL 或超过 65536 字节；请分段输入。", code: "invalid_request")
        }
        if r.x != nil || r.y != nil || r.toX != nil || r.toY != nil || r.keySpec != nil { throw Failure("type 参数无效。", code: "invalid_request") }
    case .key:
        guard let f = r.frame, f.app == app, f.pid > 0, f.windowId != 0 else { throw Failure("输入必须原样附带该应用上次返回的 frame。", code: "invalid_request") }
        try fresh(f)
        guard let spec = r.keySpec, !spec.isEmpty, spec.utf8.count <= 128 else { throw Failure("请指定支持的按键，例如 Return、super+c。", code: "invalid_request") }
        if r.x != nil || r.y != nil || r.toX != nil || r.toY != nil || r.text != nil { throw Failure("key 参数无效。", code: "invalid_request") }
    case .scroll:
        guard let f = r.frame, f.app == app, f.pid > 0, f.windowId != 0 else { throw Failure("输入必须原样附带该应用上次返回的 frame。", code: "invalid_request") }
        try fresh(f)
        guard r.direction != nil else { throw Failure("scroll 需要 direction。", code: "invalid_request") }
        if let pages = r.pages, !pages.isFinite || pages < 0.05 || pages > 20 { throw Failure("pages 需在 0.05 到 20 之间。", code: "invalid_request") }
        if r.target == nil, r.x == nil || r.y == nil { throw Failure("scroll 需要元素索引 target 或截图像素坐标 x、y。", code: "invalid_request") }
        if r.toX != nil || r.toY != nil || r.text != nil || r.keySpec != nil { throw Failure("scroll 参数无效。", code: "invalid_request") }
    case .drag:
        guard let f = r.frame, f.app == app, f.pid > 0, f.windowId != 0 else { throw Failure("输入必须原样附带该应用上次返回的 frame。", code: "invalid_request") }
        try fresh(f)
        guard let x = r.x, let y = r.y, let tx = r.toX, let ty = r.toY,
              [x, y, tx, ty].allSatisfy({ $0.isFinite }) else {
            throw Failure("drag 需要起点 x、y 和终点 toX、toY。", code: "invalid_request")
        }
        if r.target != nil || r.text != nil || r.keySpec != nil { throw Failure("drag 参数无效。", code: "invalid_request") }
    case .set:
        guard let f = r.frame, f.app == app, f.pid > 0, f.windowId != 0 else { throw Failure("输入必须原样附带该应用上次返回的 frame。", code: "invalid_request") }
        try fresh(f)
        guard r.target != nil, let t = r.text, !t.utf8.contains(0), t.utf8.count <= 65_536 else {
            throw Failure("set 需要元素索引 target 和至多 65536 字节的 text。", code: "invalid_request")
        }
        if r.x != nil || r.y != nil || r.toX != nil || r.toY != nil || r.keySpec != nil { throw Failure("set 参数无效。", code: "invalid_request") }
    case .paste:
        guard let f = r.frame, f.app == app, f.pid > 0, f.windowId != 0 else { throw Failure("输入必须原样附带该应用上次返回的 frame。", code: "invalid_request") }
        try fresh(f)
        guard let t = r.text, !t.isEmpty, t.utf8.count <= 65_536, !t.utf8.contains(0) else {
            throw Failure("paste 需要非空、不含 NUL、至多 65536 字节的 text。", code: "invalid_request")
        }
        if r.x != nil || r.y != nil || r.toX != nil || r.toY != nil || r.keySpec != nil { throw Failure("paste 参数无效。", code: "invalid_request") }
    case .apps:
        break
    }
    return r
}

struct Window: Equatable {
    let id: CGWindowID, pid: pid_t, layer: Int, rect: CGRect
}
// WindowServer returns these front to back. Only metadata is requested for non-target windows.
func windows() throws -> [Window] {
    guard let rows = CGWindowListCopyWindowInfo(.optionOnScreenOnly, kCGNullWindowID) as? [[String: Any]] else { throw covered }
    var result: [Window] = []
    for row in rows {
        guard let n = row[kCGWindowNumber as String] as? NSNumber,
              let pid = row[kCGWindowOwnerPID as String] as? NSNumber,
              let layer = row[kCGWindowLayer as String] as? NSNumber,
              let b = row[kCGWindowBounds as String] as? [String: Double],
              let x = b["X"], let y = b["Y"], let w = b["Width"], let h = b["Height"],
              [x,y,w,h].allSatisfy({ $0.isFinite }) else { throw covered }
        if w <= 0 || h <= 0 || (row[kCGWindowAlpha as String] as? NSNumber)?.doubleValue == 0 { continue }
        result.append(Window(id: n.uint32Value, pid: pid.int32Value, layer: layer.intValue, rect: CGRect(x: x, y: y, width: w, height: h)))
    }
    return result
}
func selected(_ list: [Window], _ app: NSRunningApplication) throws -> Window {
    guard !app.isTerminated, !app.isHidden,
          let w = list.first(where: { $0.pid == app.processIdentifier && $0.layer == 0 }) else {
        throw Failure("找不到该应用的可见普通窗口；请打开文稿或窗口、取消最小化并切换到所在桌面。", code: "no_window")
    }
    return w
}
@available(macOS 14.2, *)
@MainActor func application(_ r: Request) async throws -> NSRunningApplication {
    guard let bundleId = r.app else { throw Failure("缺少应用 bundle ID。", code: "invalid_request") }
    let ws = NSWorkspace.shared
    let apps = NSRunningApplication.runningApplications(withBundleIdentifier: bundleId).filter { !$0.isTerminated }
    guard apps.count <= 1 else { throw Failure("存在多个同 ID 的进程；请仅保留一个再重试。", code: "ambiguous_app") }
    let app: NSRunningApplication
    // Reopen a running app with no windows (common for TextEdit after closing
    // a document); activating its process alone won't deliver a reopen event.
    if let running = apps.first, r.action != .open || (try? selected(windows(), running)) != nil { app = running }
    else {
        guard r.action == .open, let url = ws.urlForApplication(withBundleIdentifier: bundleId), Bundle(url: url)?.bundleIdentifier == bundleId else {
            throw Failure("目标未运行或找不到此 Bundle ID 对应的应用；请确认应用名称、安装位置并重新发起任务。", code: "app_not_found")
        }
        let config = NSWorkspace.OpenConfiguration()
        config.activates = true
        do { app = try await ws.openApplication(at: url, configuration: config) }
        catch { throw Failure("无法启动目标应用；请先手动启动并打开一个普通窗口。", code: "app_not_found") }
    }
    guard app.bundleIdentifier == bundleId else { throw stale }
    if r.action == .open {
        if ws.frontmostApplication?.processIdentifier != app.processIdentifier {
            guard app.activate(options: []) else { throw Failure("系统拒绝激活应用；请手动前置后重试。", code: "focus_changed") }
        }
        for _ in 0..<30 {
            if ws.frontmostApplication?.processIdentifier == app.processIdentifier,
               (try? selected(windows(), app)) != nil { return app }
            try await Task.sleep(nanoseconds: 100_000_000)
        }
        throw Failure("应用未前置或没有可见窗口；请手动前置并打开文稿后 inspect。", code: "no_window")
    }
    return app
}

@available(macOS 14.2, *)
func snapshot(_ app: NSRunningApplication, _ bundle: String) async throws -> (frame: Frame, image: CGImage) {
    let start = nowMS(), w = try selected(windows(), app)
    let pw: Int, ph: Int, hash: String, imageForModel: CGImage
    do {
        let content = try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: true)
        guard let target = content.windows.first(where: { $0.windowID == w.id }),
              target.owningApplication?.processID == w.pid, target.owningApplication?.bundleIdentifier == bundle,
              target.frame == w.rect else { throw stale }
        // Never create a display filter or fall back to capturing a screen rectangle.
        let filter = SCContentFilter(desktopIndependentWindow: target)
        guard filter.contentRect.size == w.rect.size else { throw stale }
        let scale = min(CGFloat(filter.pointPixelScale), 2048 / max(w.rect.width, w.rect.height))
        guard scale.isFinite, scale > 0 else { throw stale }
        pw = max(1, Int((w.rect.width * scale).rounded())); ph = max(1, Int((w.rect.height * scale).rounded()))
        let config = SCStreamConfiguration()
        config.width = pw; config.height = ph; config.scalesToFit = true; config.showsCursor = false
        config.ignoreShadowsSingleWindow = true; config.includeChildWindows = false
        config.ignoreGlobalClipSingleWindow = true
        let image = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: config)
        guard image.width == pw, image.height == ph else { throw stale }
        // The PNG container (including ancillary metadata) isn't a pixel identity.
        // Hash tightly packed sRGB RGBA and encode that same raster for the caller.
        let stride = pw * 4
        guard let colorSpace = CGColorSpace(name: CGColorSpace.sRGB),
              let raster = CGContext(data: nil, width: pw, height: ph, bitsPerComponent: 8,
                                     bytesPerRow: stride, space: colorSpace,
                                     bitmapInfo: CGBitmapInfo.byteOrder32Big.rawValue | CGImageAlphaInfo.premultipliedLast.rawValue) else { throw Failure("无法创建截图像素缓冲区。", code: "capture_failed") }
        raster.setBlendMode(.copy)
        raster.draw(image, in: CGRect(x: 0, y: 0, width: CGFloat(pw), height: CGFloat(ph)))
        guard let pixels = raster.data else { throw Failure("无法读取截图像素。", code: "capture_failed") }
        var digest = SHA256()
        digest.update(bufferPointer: UnsafeRawBufferPointer(start: pixels, count: stride * ph))
        hash = digest.finalize().map { String(format: "%02x", $0) }.joined()
        guard let normalized = raster.makeImage() else { throw Failure("无法生成截图。", code: "capture_failed") }
        imageForModel = normalized
    } catch let e as Failure { throw e }
    catch { throw Failure("无法截取指定窗口；请确认屏幕录制权限、窗口未受保护且桌面已解锁。", code: "capture_failed") }
    guard try selected(windows(), app) == w else { throw stale }
    return (Frame(app: bundle, pid: w.pid, windowId: w.id, x: w.rect.origin.x, y: w.rect.origin.y, width: w.rect.width, height: w.rect.height, pixelWidth: pw, pixelHeight: ph, capturedAt: start, sha256: hash), imageForModel)
}

// Compress only the image sent to the model; staleness checks use the pixel hash.
func encodeReply(_ shot: (frame: Frame, image: CGImage)) throws -> Reply {
    let png = NSMutableData()
    guard let dest = CGImageDestinationCreateWithData(png, UTType.png.identifier as CFString, 1, nil) else { throw Failure("无法创建 PNG 编码器。", code: "capture_failed") }
    CGImageDestinationAddImage(dest, shot.image, nil)
    guard CGImageDestinationFinalize(dest) else { throw Failure("PNG 编码失败；请缩小窗口后重试。", code: "capture_failed") }
    guard png.length <= 4 * 1024 * 1024 else { throw Failure("PNG 超过 4 MiB；请缩小窗口后重试。", code: "capture_failed") }
    return Reply(frame: shot.frame, image: png as Data)
}

func attribute(_ e: AXUIElement, _ name: String) throws -> CFTypeRef {
    var v: CFTypeRef?
    guard AXUIElementCopyAttributeValue(e, name as CFString, &v) == .success, let value = v else { throw focus }
    return value
}
func optionalAttribute(_ e: AXUIElement, _ name: String) -> CFTypeRef? {
    var v: CFTypeRef?
    guard AXUIElementCopyAttributeValue(e, name as CFString, &v) == .success else { return nil }
    return v
}
func element(_ e: AXUIElement, _ name: String) throws -> AXUIElement {
    let v = try attribute(e, name)
    guard CFGetTypeID(v) == AXUIElementGetTypeID() else { throw focus }
    return v as! AXUIElement
}
func containingWindow(_ e: AXUIElement, _ w: AXUIElement) throws -> Bool {
    if CFEqual(e, w) { return true }
    return try CFEqual(element(e, kAXWindowAttribute), w)
}
func axRect(_ w: AXUIElement) throws -> CGRect {
    let p = try attribute(w, kAXPositionAttribute), s = try attribute(w, kAXSizeAttribute)
    var origin = CGPoint.zero, size = CGSize.zero
    guard CFGetTypeID(p) == AXValueGetTypeID(), CFGetTypeID(s) == AXValueGetTypeID(),
          AXValueGetValue(p as! AXValue, .cgPoint, &origin), AXValueGetValue(s as! AXValue, .cgSize, &size) else { throw focus }
    return CGRect(origin: origin, size: size)
}
func sameRect(_ a: CGRect, _ b: CGRect) -> Bool {
    abs(a.minX - b.minX) < 1 && abs(a.minY - b.minY) < 1 && abs(a.width - b.width) < 1 && abs(a.height - b.height) < 1
}

// The focused window's accessibility rectangle is the only public bridge from a
// CGWindowID to an AX element. Require an unambiguous geometry match.
@available(macOS 14.2, *)
@MainActor func axWindow(_ ax: AXUIElement, _ f: Frame) throws -> AXUIElement {
    if let v = optionalAttribute(ax, kAXFocusedWindowAttribute), CFGetTypeID(v) == AXUIElementGetTypeID() {
        let w = v as! AXUIElement
        if let r = try? axRect(w), sameRect(r, CGRect(x: f.x, y: f.y, width: f.width, height: f.height)) { return w }
    }
    if let list = optionalAttribute(ax, kAXWindowsAttribute) as? [AXUIElement] {
        for w in list {
            if let r = try? axRect(w), sameRect(r, CGRect(x: f.x, y: f.y, width: f.width, height: f.height)) { return w }
        }
    }
    throw stale
}

let axAttributes = ["AXRole", "AXSubrole", "AXTitle", "AXDescription", "AXValue", "AXIdentifier",
                    "AXEnabled", "AXSelected", "AXFocused", "AXPosition", "AXSize", "AXChildren"]

func attributeValues(_ e: AXUIElement) -> [Any] {
    var out: CFArray?
    let err = AXUIElementCopyMultipleAttributeValues(e, axAttributes as CFArray, [], &out)
    guard err == .success, let list = out as? [Any], list.count == axAttributes.count else {
        return axAttributes.map { optionalAttribute(e, $0) ?? NSNull() }
    }
    return list
}
func string(_ value: Any?) -> String? {
    guard let value, !(value is NSNull), let s = value as? String else { return nil }
    return s
}
func bool(_ value: Any?) -> Bool? {
    guard let value, !(value is NSNull) else { return nil }
    if let b = value as? Bool { return b }
    return (value as? NSNumber)?.boolValue
}
func rect(_ value: Any?) -> CGRect? {
    guard let v = value, !(v is NSNull), CFGetTypeID(v as CFTypeRef) == AXValueGetTypeID() else { return nil }
    let ax = v as! AXValue
    var origin = CGPoint.zero, size = CGSize.zero
    guard AXValueGetValue(ax, .cgPoint, &origin) || AXValueGetValue(ax, .cgSize, &size) else { return nil }
    return CGRect(origin: origin, size: size)
}
func escape(_ s: String, limit: Int = 160) -> String {
    let clipped = s.count > limit ? String(s.prefix(limit)) + "…" : s
    return clipped.replacingOccurrences(of: "\\", with: "\\\\")
        .replacingOccurrences(of: "\"", with: "\\\"")
        .replacingOccurrences(of: "\n", with: "\\n")
        .replacingOccurrences(of: "\r", with: "\\r")
        .replacingOccurrences(of: "\t", with: "\\t")
}
func actionNames(_ e: AXUIElement) -> [String] {
    var names: CFArray?
    guard AXUIElementCopyActionNames(e, &names) == .success, let list = names as? [String] else { return [] }
    return Array(list.prefix(6))
}
func supports(_ e: AXUIElement, _ action: String) -> Bool {
    var names: CFArray?
    guard AXUIElementCopyActionNames(e, &names) == .success, let list = names as? [String] else { return false }
    return list.contains(action)
}
struct AXSnapshot {
    let elements: [Element]
    let truncated: Bool
}

// Re-resolve just the path of an indexed target. Never keep AX handles across
// observations or use a new node unless its complete key still matches.
@available(macOS 14.2, *)
@MainActor func resolveTarget(_ key: String, _ f: Frame) throws -> AXUIElement {
    let ax = AXUIElementCreateApplication(f.pid)
    AXUIElementSetMessagingTimeout(ax, 0.5)
    let window = try element(ax, kAXFocusedWindowAttribute)
    guard sameRect(try axRect(window), CGRect(x: f.x, y: f.y, width: f.width, height: f.height)) else { throw focus }
    var node = window
    let path = key.prefix { $0 != "|" }
    let indices = path.split(separator: ".", omittingEmptySubsequences: false)
    guard indices.first == "w", indices.count <= 41 else { throw stale }
    for part in indices.dropFirst() {
        try checkConnected()
        var children: CFArray?
        guard let index = Int(part), index >= 0,
              AXUIElementCopyAttributeValues(node, kAXChildrenAttribute as CFString, index, 1, &children) == .success,
              let child = (children as? [AXUIElement])?.first else { throw stale }
        node = child
    }
    let role = string(optionalAttribute(node, kAXRoleAttribute)) ?? "AXUnknown"
    let identifier = string(optionalAttribute(node, kAXIdentifierAttribute)) ?? ""
    guard "\(path)|\(role)|\(identifier)" == key else { throw stale }
    var pid: pid_t = 0
    guard AXUIElementGetPid(node, &pid) == .success, pid == f.pid, try containingWindow(node, window) else { throw focus }
    return node
}

// Stable keys keep element indices meaningful across consecutive observations:
// the path + role + identifier identify a node, and prior ids are reused. A
// changed tree adds or drops indices instead of renumbering everything.
@available(macOS 14.2, *)
@MainActor func axSnapshot(_ app: NSRunningApplication, _ f: Frame, _ previous: [String: Int]) throws -> AXSnapshot {
    guard AXIsProcessTrusted() else { throw axDenied }
    let ax = AXUIElementCreateApplication(f.pid)
    AXUIElementSetMessagingTimeout(ax, 0.5)
    let window = try axWindow(ax, f)
    let windowRect = CGRect(x: f.x, y: f.y, width: f.width, height: f.height)
    var nextId = (previous.values.max() ?? -1) + 1
    var elements: [Element] = []
    var chars = 0
    var truncated = false
    var stack: [(AXUIElement, String, Int)] = [(window, "w", 0)]
    while let (node, path, depth) = stack.popLast() {
        try checkConnected()
        guard elements.count < 300, depth <= 40, chars < 48_000 else { truncated = true; break }
        let a = attributeValues(node)
        let role = string(a[0]) ?? "AXUnknown"
        let identifier = string(a[5]) ?? ""
        let key = "\(path)|\(role)|\(identifier)"
        let id: Int
        if let known = previous[key] { id = known } else { id = nextId; nextId += 1 }
        var parts = [role]
        if let subrole = string(a[1]), !subrole.isEmpty { parts.append("(\(subrole))") }
        if let title = string(a[2]) ?? string(a[3]), !title.isEmpty { parts.append("\"\(escape(title))\"") }
        if !identifier.isEmpty { parts.append("#\(escape(identifier, limit: 80))") }
        if let value = string(a[4]) { if !value.isEmpty { parts.append("value=\"\(escape(value))\"") } }
        else if let number = a[4] as? NSNumber, !(a[4] is Bool) { parts.append("value=\(number)") }
        if bool(a[6]) == false { parts.append("disabled") }
        if bool(a[7]) == true { parts.append("selected") }
        if bool(a[8]) == true { parts.append("focused") }
        let actions = actionNames(node)
        if !actions.isEmpty { parts.append("[\(actions.joined(separator: ","))]") }
        var nodeRect: CGRect?
        if let p = rect(a[9]), let s = rect(a[10]), s.width > 0, s.height > 0 {
            nodeRect = CGRect(origin: p.origin, size: s.size)
        } else if role == "AXWindow" {
            nodeRect = windowRect
        }
        if let r = nodeRect, r.intersects(windowRect) {
            let sx = (r.minX - f.x) * Double(f.pixelWidth) / f.width
            let sy = (r.minY - f.y) * Double(f.pixelHeight) / f.height
            let sw = r.width * Double(f.pixelWidth) / f.width
            let sh = r.height * Double(f.pixelHeight) / f.height
            parts.append("@(\(Int(sx.rounded())),\(Int(sy.rounded())) \(max(0, Int(sw.rounded())))x\(max(0, Int(sh.rounded()))))")
        }
        let text = parts.joined(separator: " ")
        chars += text.count
        elements.append(Element(id: id, key: key, depth: depth, text: text))
        let children = (a[11] as? [AXUIElement]) ?? []
        for (i, child) in children.enumerated().reversed() {
            stack.append((child, "\(path).\(i)", depth + 1))
        }
    }
    guard !elements.isEmpty else { throw Failure("没有读到该窗口的无障碍树；请确认辅助功能权限并重新 inspect。", code: "ax_denied") }
    return AXSnapshot(elements: elements, truncated: truncated)
}

struct KeySpec {
    let code: CGKeyCode
    let flags: CGEventFlags
}
func parseKey(_ spec: String) throws -> KeySpec {
    let named: [String: CGKeyCode] = [
        "return": CGKeyCode(kVK_Return), "enter": CGKeyCode(kVK_Return), "tab": CGKeyCode(kVK_Tab),
        "escape": CGKeyCode(kVK_Escape), "esc": CGKeyCode(kVK_Escape), "space": CGKeyCode(kVK_Space),
        "backspace": CGKeyCode(kVK_Delete), "delete": CGKeyCode(kVK_Delete), "forwarddelete": CGKeyCode(kVK_ForwardDelete),
        "left": CGKeyCode(kVK_LeftArrow), "right": CGKeyCode(kVK_RightArrow),
        "up": CGKeyCode(kVK_UpArrow), "down": CGKeyCode(kVK_DownArrow),
        "help": CGKeyCode(kVK_Help), "insert": CGKeyCode(kVK_Help),
        "home": CGKeyCode(kVK_Home), "end": CGKeyCode(kVK_End),
        "pageup": CGKeyCode(kVK_PageUp), "pagedown": CGKeyCode(kVK_PageDown),
        "kp_plus": CGKeyCode(kVK_ANSI_KeypadPlus), "kp_minus": CGKeyCode(kVK_ANSI_KeypadMinus),
        "kp_multiply": CGKeyCode(kVK_ANSI_KeypadMultiply), "kp_divide": CGKeyCode(kVK_ANSI_KeypadDivide),
        "kp_decimal": CGKeyCode(kVK_ANSI_KeypadDecimal), "kp_enter": CGKeyCode(kVK_ANSI_KeypadEnter),
        "kp_equal": CGKeyCode(kVK_ANSI_KeypadEquals), "kp_clear": CGKeyCode(kVK_ANSI_KeypadClear),
        "minus": CGKeyCode(kVK_ANSI_Minus), "-": CGKeyCode(kVK_ANSI_Minus),
        "equal": CGKeyCode(kVK_ANSI_Equal), "=": CGKeyCode(kVK_ANSI_Equal),
        "comma": CGKeyCode(kVK_ANSI_Comma), ",": CGKeyCode(kVK_ANSI_Comma),
        "period": CGKeyCode(kVK_ANSI_Period), ".": CGKeyCode(kVK_ANSI_Period),
        "slash": CGKeyCode(kVK_ANSI_Slash), "/": CGKeyCode(kVK_ANSI_Slash),
        "semicolon": CGKeyCode(kVK_ANSI_Semicolon), ";": CGKeyCode(kVK_ANSI_Semicolon),
        "quote": CGKeyCode(kVK_ANSI_Quote), "'": CGKeyCode(kVK_ANSI_Quote),
        "backtick": CGKeyCode(kVK_ANSI_Grave), "`": CGKeyCode(kVK_ANSI_Grave),
        "leftbracket": CGKeyCode(kVK_ANSI_LeftBracket), "[": CGKeyCode(kVK_ANSI_LeftBracket),
        "rightbracket": CGKeyCode(kVK_ANSI_RightBracket), "]": CGKeyCode(kVK_ANSI_RightBracket),
        "backslash": CGKeyCode(kVK_ANSI_Backslash), "\\": CGKeyCode(kVK_ANSI_Backslash),
    ]
    let letters = Array("abcdefghijklmnopqrstuvwxyz")
    let letterCodes: [CGKeyCode] = [CGKeyCode(kVK_ANSI_A), CGKeyCode(kVK_ANSI_B), CGKeyCode(kVK_ANSI_C), CGKeyCode(kVK_ANSI_D),
        CGKeyCode(kVK_ANSI_E), CGKeyCode(kVK_ANSI_F), CGKeyCode(kVK_ANSI_G), CGKeyCode(kVK_ANSI_H), CGKeyCode(kVK_ANSI_I),
        CGKeyCode(kVK_ANSI_J), CGKeyCode(kVK_ANSI_K), CGKeyCode(kVK_ANSI_L), CGKeyCode(kVK_ANSI_M), CGKeyCode(kVK_ANSI_N),
        CGKeyCode(kVK_ANSI_O), CGKeyCode(kVK_ANSI_P), CGKeyCode(kVK_ANSI_Q), CGKeyCode(kVK_ANSI_R), CGKeyCode(kVK_ANSI_S),
        CGKeyCode(kVK_ANSI_T), CGKeyCode(kVK_ANSI_U), CGKeyCode(kVK_ANSI_V), CGKeyCode(kVK_ANSI_W), CGKeyCode(kVK_ANSI_X),
        CGKeyCode(kVK_ANSI_Y), CGKeyCode(kVK_ANSI_Z)]
    let digitCodes: [CGKeyCode] = [CGKeyCode(kVK_ANSI_0), CGKeyCode(kVK_ANSI_1), CGKeyCode(kVK_ANSI_2), CGKeyCode(kVK_ANSI_3),
        CGKeyCode(kVK_ANSI_4), CGKeyCode(kVK_ANSI_5), CGKeyCode(kVK_ANSI_6), CGKeyCode(kVK_ANSI_7), CGKeyCode(kVK_ANSI_8), CGKeyCode(kVK_ANSI_9)]
    let rawTokens = spec.components(separatedBy: "+").map { $0.trimmingCharacters(in: .whitespaces) }
    let tokens = rawTokens.map { $0.lowercased() }
    guard let last = tokens.last, !last.isEmpty else { throw Failure("按键格式无效，例如 Return、super+c。", code: "invalid_request") }
    var flags: CGEventFlags = []
    for token in tokens.dropLast() {
        let before = flags
        switch token {
        case "cmd", "command", "super", "meta": flags.insert(.maskCommand)
        case "ctrl", "control": flags.insert(.maskControl)
        case "alt", "option", "opt": flags.insert(.maskAlternate)
        case "shift": flags.insert(.maskShift)
        case "fn": flags.insert(.maskSecondaryFn)
        default: throw Failure("不支持的修饰键：\(token)", code: "invalid_request")
        }
        guard flags != before else { throw Failure("重复的修饰键。", code: "invalid_request") }
    }
    if last.count == 1, let ch = last.first, ch.isLetter, let i = letters.firstIndex(of: ch) {
        if rawTokens.count == 1, rawTokens.last?.first?.isUppercase == true { flags.insert(.maskShift) }
        return KeySpec(code: letterCodes[i], flags: flags)
    }
    if last.count == 1, let ch = last.first, let d = ch.wholeNumberValue, d >= 0, d <= 9 {
        return KeySpec(code: digitCodes[d], flags: flags)
    }
    if let code = named[last] { return KeySpec(code: code, flags: flags) }
    if last.hasPrefix("f"), let n = Int(last.dropFirst()), n >= 1, n <= 20 {
        let codes: [CGKeyCode] = [CGKeyCode(kVK_F1), CGKeyCode(kVK_F2), CGKeyCode(kVK_F3), CGKeyCode(kVK_F4),
            CGKeyCode(kVK_F5), CGKeyCode(kVK_F6), CGKeyCode(kVK_F7), CGKeyCode(kVK_F8),
            CGKeyCode(kVK_F9), CGKeyCode(kVK_F10), CGKeyCode(kVK_F11), CGKeyCode(kVK_F12),
            CGKeyCode(kVK_F13), CGKeyCode(kVK_F14), CGKeyCode(kVK_F15), CGKeyCode(kVK_F16),
            CGKeyCode(kVK_F17), CGKeyCode(kVK_F18), CGKeyCode(kVK_F19), CGKeyCode(kVK_F20)]
        return KeySpec(code: codes[n - 1], flags: flags)
    }
    if last.hasPrefix("kp_"), let d = Int(last.dropFirst(3)), d >= 0, d <= 9 {
        let codes: [CGKeyCode] = [CGKeyCode(kVK_ANSI_Keypad0), CGKeyCode(kVK_ANSI_Keypad1), CGKeyCode(kVK_ANSI_Keypad2),
            CGKeyCode(kVK_ANSI_Keypad3), CGKeyCode(kVK_ANSI_Keypad4), CGKeyCode(kVK_ANSI_Keypad5), CGKeyCode(kVK_ANSI_Keypad6),
            CGKeyCode(kVK_ANSI_Keypad7), CGKeyCode(kVK_ANSI_Keypad8), CGKeyCode(kVK_ANSI_Keypad9)]
        return KeySpec(code: codes[d], flags: flags)
    }
    throw Failure("不支持的按键：\(last)", code: "invalid_request")
}

// True when `ancestor` is `node` or one of its ancestors.
func isAncestor(_ ancestor: AXUIElement, of node: AXUIElement) -> Bool {
    var current: AXUIElement? = node
    for _ in 0..<16 {
        guard let e = current else { return false }
        if CFEqual(e, ancestor) { return true }
        current = optionalAttribute(e, kAXParentAttribute).flatMap { CFGetTypeID($0) == AXUIElementGetTypeID() ? ($0 as! AXUIElement) : nil }
    }
    return false
}

// Public AX doesn't expose CGWindowID. Require an unambiguous geometry match in
// this PID, plus AX window equality for the actual hit/focused element.
@available(macOS 14.2, *)
@MainActor func checkInput(_ app: NSRunningApplication, _ f: Frame, _ point: CGPoint?, expected: AXUIElement? = nil, focusedElement: inout AXUIElement?) throws {
    try fresh(f)
    guard AXIsProcessTrusted(), CGPreflightPostEventAccess() else { throw axDenied }
    guard !IsSecureEventInputEnabled() else { throw Failure("安全输入已启用；请退出密码输入界面后重试。", code: "secure_input") }
    guard app.processIdentifier == f.pid, app.bundleIdentifier == f.app, app.isActive,
          NSWorkspace.shared.frontmostApplication?.processIdentifier == f.pid else { throw focus }
    let list = try windows(), w = try selected(list, app)
    guard w.id == f.windowId, w.rect == CGRect(x: f.x, y: f.y, width: f.width, height: f.height) else { throw stale }
    guard list.filter({ $0.pid == f.pid && $0.rect == w.rect }).count == 1 else { throw focus }
    let ax = AXUIElementCreateApplication(f.pid)
    AXUIElementSetMessagingTimeout(ax, 0.5)
    let aw = try element(ax, kAXFocusedWindowAttribute)
    guard try axRect(aw) == w.rect else { throw focus }
    func unobstructed(_ rows: [Window]) -> Bool {
        if let p = point {
            // Quartz uses top-left coordinates. AppKit's screen origin is the
            // bottom-left of the primary display, including on multi-display Macs.
            let screenPoint = NSPoint(x: p.x, y: CGDisplayBounds(CGMainDisplayID()).height - p.y)
            return NSWindow.windowNumber(at: screenPoint, belowWindowWithWindowNumber: 0) == Int(w.id)
        }
        // Keyboard input reaches the frontmost app wherever its window sits, so
        // only another app's normal window (layer 0) can make this target stale.
        // System chrome — menu bar, Dock, screenshot overlays, panels — is layered
        // above every window and covers the whole screen, but never steals keys.
        let above = rows.prefix { $0.id != w.id }
        return !above.contains { $0.layer == 0 && !$0.rect.intersection(w.rect).isEmpty }
    }
    guard unobstructed(list) else { throw covered }
    if let p = point {
        var display = CGDirectDisplayID(), count: UInt32 = 0
        guard w.rect.contains(p), CGGetDisplaysWithPoint(p, 1, &display, &count) == .success, count > 0 else { throw covered }
        var hit: AXUIElement?, owner: pid_t = 0
        guard AXUIElementCopyElementAtPosition(AXUIElementCreateSystemWide(), Float(p.x), Float(p.y), &hit) == .success,
              let h = hit, AXUIElementGetPid(h, &owner) == .success, owner == f.pid, try containingWindow(h, aw) else { throw covered }
        if let expected, !isAncestor(expected, of: h) { throw Failure("该索引已不在点击位置；请重新 inspect 后重试。", code: "stale_view") }
    } else {
        let field = try element(ax, kAXFocusedUIElementAttribute)
        guard try containingWindow(field, aw) else { throw focus }
        if let expected, !isAncestor(expected, of: field) { throw Failure("目标控件未获得焦点；请重新 inspect 后重试。", code: "stale_view") }
        if let previous = focusedElement, !CFEqual(previous, field) { throw focus }
        focusedElement = field
    }
    // AX calls cross process boundaries. Check the WindowServer state again after them,
    // immediately before posting. macOS provides no atomic test-and-post operation.
    let latest = try windows()
    guard try selected(latest, app) == w, app.isActive,
          latest.filter({ $0.pid == f.pid && $0.rect == w.rect }).count == 1,
          NSWorkspace.shared.frontmostApplication?.processIdentifier == f.pid else { throw focus }
    guard unobstructed(latest) else { throw covered }
    // A password field may have enabled secure input while AX was answering.
    guard !IsSecureEventInputEnabled() else { throw Failure("安全输入已启用；请退出密码输入界面后重试。", code: "secure_input") }
    try fresh(f)
    try checkReadyForInput()
}

func checkReadyForInput() throws {
    try checkConnected()
    let held = CGEventSource.flagsState(.combinedSessionState)
    guard held.intersection([.maskCommand, .maskControl, .maskAlternate, .maskShift, .maskSecondaryFn]).isEmpty,
          !Button.allCases.contains(where: { CGEventSource.buttonState(.combinedSessionState, button: $0.number) }) else {
        throw Failure("请松开修饰键和鼠标按钮，重新 inspect 后重试。", code: "modifiers_held")
    }
}

// No further request is allowed before the reply. EOF means cancellation.
func checkConnected() throws {
    var input = pollfd(fd: STDIN_FILENO, events: Int16(POLLIN), revents: 0)
    guard poll(&input, 1, 0) == 0 else { throw Failure("桌面操作已取消。", code: "cancelled") }
}

@MainActor func checkActive(_ app: NSRunningApplication, _ f: Frame, requireBounds: Bool = false) throws {
    try checkConnected()
    let list = try windows(), window = try selected(list, app)
    guard !IsSecureEventInputEnabled(), app.isActive, NSWorkspace.shared.frontmostApplication?.processIdentifier == f.pid,
          window.id == f.windowId else { throw focus }
    // A drag can move the window itself. Direct AX actions require the original bounds.
    if requireBounds {
        guard window.rect == CGRect(x: f.x, y: f.y, width: f.width, height: f.height),
              list.filter({ $0.pid == f.pid && $0.rect == window.rect }).count == 1 else { throw stale }
    }
}

@MainActor func hold(_ app: NSRunningApplication, _ f: Frame, _ milliseconds: Int) throws {
    let until = DispatchTime.now().uptimeNanoseconds + UInt64(milliseconds) * 1_000_000
    while true {
        let now = DispatchTime.now().uptimeNanoseconds
        if now >= until { return }
        usleep(useconds_t(min(20_000, (until - now) / 1000)))
        try checkActive(app, f)
    }
}

@available(macOS 14.2, *)
@MainActor func postPointer(_ app: NSRunningApplication, _ f: Frame, _ r: Request, _ p: CGPoint,
                            end: CGPoint? = nil, expected: AXUIElement? = nil, posted: inout Bool) throws {
    guard let src = CGEventSource(stateID: .privateState) else { throw Failure("无法创建输入源；请检查辅助功能权限。", code: "input_failed") }
    let button = r.button ?? .left
    var focusedElement: AXUIElement?
    func mouse(_ type: CGEventType, _ point: CGPoint) throws -> CGEvent {
        guard let event = CGEvent(mouseEventSource: src, mouseType: type, mouseCursorPosition: point, mouseButton: button.number) else {
            throw Failure("无法创建鼠标事件；请检查辅助功能权限。", code: "input_failed")
        }
        event.flags = r.modifier?.flag ?? []
        event.setIntegerValueField(.mouseEventButtonNumber, value: Int64(button.number.rawValue))
        return event
    }
    if r.action == .move {
        let move = try mouse(.mouseMoved, p)
        try checkInput(app, f, p, expected: expected, focusedElement: &focusedElement)
        move.post(tap: .cghidEventTap)
        posted = true
        return
    }
    if let end { try checkInput(app, f, end, focusedElement: &focusedElement) }
    for n in 1...(r.count ?? 1) {
        let down = try mouse(button.events.down, p), up = try mouse(button.events.up, p)
        down.setIntegerValueField(.mouseEventClickState, value: Int64(n))
        up.setIntegerValueField(.mouseEventClickState, value: Int64(n))
        try checkInput(app, f, p, expected: expected, focusedElement: &focusedElement)
        // Use the HID tap for Catalyst apps. Release even on cancellation, at
        // the last verified point, never at an unvisited drag destination.
        down.timestamp = DispatchTime.now().uptimeNanoseconds
        down.post(tap: .cghidEventTap)
        posted = true
        defer {
            up.timestamp = DispatchTime.now().uptimeNanoseconds
            up.post(tap: .cghidEventTap)
        }
        if let ms = r.holdMs { try hold(app, f, ms) }
        if let end {
            for i in 1...14 {
                usleep(12_000)
                try checkActive(app, f)
                let t = Double(i) / 14
                let next = CGPoint(x: p.x + (end.x - p.x) * t, y: p.y + (end.y - p.y) * t)
                let screen = NSPoint(x: next.x, y: CGDisplayBounds(CGMainDisplayID()).height - next.y)
                guard NSWindow.windowNumber(at: screen, belowWindowWithWindowNumber: 0) == Int(f.windowId) else { throw covered }
                try mouse(button.events.drag, next).post(tap: .cghidEventTap)
                up.location = next
            }
        }
    }
}

@available(macOS 14.2, *)
@MainActor func postKey(_ app: NSRunningApplication, _ f: Frame, _ spec: KeySpec, expected: AXUIElement?, holdMs: Int? = nil,
                        pasteboardChange: Int? = nil, posted: inout Bool) throws {
    guard let src = CGEventSource(stateID: .privateState) else { throw Failure("无法创建输入源；请检查辅助功能权限。", code: "input_failed") }
    var focusedElement: AXUIElement?
    guard let down = CGEvent(keyboardEventSource: src, virtualKey: spec.code, keyDown: true),
          let up = CGEvent(keyboardEventSource: src, virtualKey: spec.code, keyDown: false) else {
        throw Failure("无法创建输入事件；请检查辅助功能权限。", code: "input_failed")
    }
    down.flags = spec.flags
    up.flags = spec.flags
    try checkInput(app, f, nil, expected: expected, focusedElement: &focusedElement)
    // AX checks can block while the user copies something else.
    if let pasteboardChange {
        guard NSPasteboard.general.changeCount == pasteboardChange else {
            throw Failure("剪贴板已变化，未发送粘贴按键。", code: "paste_failed")
        }
        try checkConnected()
    }
    down.timestamp = DispatchTime.now().uptimeNanoseconds
    down.postToPid(f.pid)
    posted = true
    defer {
        up.timestamp = DispatchTime.now().uptimeNanoseconds
        up.postToPid(f.pid)
    }
    if let ms = holdMs { try hold(app, f, ms) }
}

@available(macOS 14.2, *)
@MainActor func typeText(_ app: NSRunningApplication, _ f: Frame, _ text: String, expected: AXUIElement?, posted: inout Bool) throws {
    guard let src = CGEventSource(stateID: .privateState) else { throw Failure("无法创建输入源；请检查辅助功能权限。", code: "input_failed") }
    var focusedElement: AXUIElement?
    // One grapheme per key event: apps that read keys one at a time (Mac
    // Catalyst calculators, games) drop the rest of a multi-character payload,
    // and a single grapheme never splits a surrogate pair or a combining mark.
    let ax = AXUIElementCreateApplication(f.pid)
    AXUIElementSetMessagingTimeout(ax, 0.5)
    var isTextField: Bool?
    var remaining = 0
    var deadline: UInt64 = 0
    for character in text {
        let units = Array(String(character).utf16)
        let control = units.contains { $0 < 32 || $0 == 127 }
        guard let down = CGEvent(keyboardEventSource: src, virtualKey: 0, keyDown: true),
              let up = CGEvent(keyboardEventSource: src, virtualKey: 0, keyDown: false) else {
            throw Failure("无法创建输入事件；请检查辅助功能权限。", code: "input_failed")
        }
        for e in [down, up] { units.withUnsafeBufferPointer { e.keyboardSetUnicodeString(stringLength: $0.count, unicodeString: $0.baseAddress!) } }
        // Avoid two full window enumerations per character in a text field.
        // Always check the focused control, even inside a short burst. Other
        // controls and transitions such as Tab still get the full check.
        let fullCheck = remaining == 0 || control || DispatchTime.now().uptimeNanoseconds >= deadline
        if !fullCheck, let field = focusedElement {
            guard CFEqual(try element(ax, kAXFocusedUIElementAttribute), field), app.isActive,
                  NSWorkspace.shared.frontmostApplication?.processIdentifier == f.pid,
                  !IsSecureEventInputEnabled() else { throw focus }
            try fresh(f)
            try checkReadyForInput()
            remaining -= 1
        } else {
            try checkInput(app, f, nil, expected: expected, focusedElement: &focusedElement)
            remaining = 0
        }
        down.postToPid(f.pid); up.postToPid(f.pid)
        posted = true
        if isTextField == nil, let field = focusedElement {
            let role = string(optionalAttribute(field, kAXRoleAttribute))
            isTextField = role == kAXTextFieldRole || role == kAXTextAreaRole
        }
        if fullCheck, !control, isTextField == true {
            remaining = 11
            deadline = DispatchTime.now().uptimeNanoseconds + 40_000_000
        }
    }
}

@available(macOS 14.2, *)
@MainActor func postScroll(_ app: NSRunningApplication, _ f: Frame, _ p: CGPoint, _ direction: Direction, _ pages: Double, modifier: Modifier?, expected: AXUIElement?, posted: inout Bool) throws {
    guard let src = CGEventSource(stateID: .privateState) else { throw Failure("无法创建输入源；请检查辅助功能权限。", code: "input_failed") }
    var focusedElement: AXUIElement?
    let vertical = direction == .up || direction == .down
    let amount = max(1, Int((pages * (vertical ? f.height : f.width) * 0.85).rounded()))
    let chunks = min(amount, 3)
    for i in 0..<chunks {
        let step = (i + 1) * amount / chunks - i * amount / chunks
        let wheel1: Int32 = vertical ? (direction == .up ? Int32(step) : -Int32(step)) : 0
        let wheel2: Int32 = vertical ? 0 : (direction == .right ? Int32(step) : -Int32(step))
        guard let event = CGEvent(scrollWheelEvent2Source: src, units: .pixel, wheelCount: 2, wheel1: wheel1, wheel2: wheel2, wheel3: 0) else {
            throw Failure("无法创建滚动事件；请检查辅助功能权限。", code: "input_failed")
        }
        event.location = p
        event.flags = modifier?.flag ?? []
        try checkInput(app, f, p, expected: expected, focusedElement: &focusedElement)
        event.postToPid(f.pid)
        posted = true
        if i + 1 < chunks { usleep(6_000) }
    }
}

func savePasteboard() -> [[NSPasteboard.PasteboardType: Data]] {
    (NSPasteboard.general.pasteboardItems ?? []).map { item in
        var data: [NSPasteboard.PasteboardType: Data] = [:]
        for type in item.types { if let value = item.data(forType: type) { data[type] = value } }
        return data
    }
}
func restorePasteboard(_ saved: [[NSPasteboard.PasteboardType: Data]]) {
    let board = NSPasteboard.general
    board.clearContents()
    let items = saved.map { data -> NSPasteboardItem in
        let item = NSPasteboardItem()
        for (type, value) in data { item.setData(value, forType: type) }
        return item
    }
    if !items.isEmpty { board.writeObjects(items) }
}

// After input, let the window paint and animations finish before the next capture.
// The model never needs to sleep between calls.
@available(macOS 14.2, *)
@MainActor func settled(_ app: NSRunningApplication, _ bundle: String) async throws -> (frame: Frame, image: CGImage) {
    try await Task.sleep(nanoseconds: 60_000_000)
    var shot = try await snapshot(app, bundle)
    for delay: UInt64 in [50, 90, 150] {
        try await Task.sleep(nanoseconds: delay * 1_000_000)
        try checkConnected()
        let next = try await snapshot(app, bundle)
        if next.frame.sha256 == shot.frame.sha256 { return next }
        shot = next
    }
    return shot
}

func appsReply() throws -> Reply {
    var counts: [pid_t: Int] = [:]
    if let list = try? windows() {
        for w in list where w.layer == 0 { counts[w.pid, default: 0] += 1 }
    }
    let apps = NSWorkspace.shared.runningApplications
        .filter { !$0.isTerminated && $0.activationPolicy == .regular }
        .compactMap { app -> AppInfo? in
            guard let bundleId = app.bundleIdentifier else { return nil }
            return AppInfo(bundleId: bundleId, name: app.localizedName ?? bundleId,
                           active: app.isActive, windows: counts[app.processIdentifier] ?? 0)
        }
        .sorted { a, b in a.active != b.active ? a.active : a.name.localizedCaseInsensitiveCompare(b.name) == .orderedAscending }
    return Reply(apps: apps)
}

@available(macOS 14.2, *)
func write(_ reply: Reply) throws {
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.withoutEscapingSlashes] // keep stdout below 6 MiB, including base64
    var out = try encoder.encode(reply); out.append(0x0a)
    FileHandle.standardOutput.write(out)
}

@available(macOS 14.2, *)
@MainActor func run(_ r: Request) async throws {
    if r.action == .apps {
        try write(appsReply())
        return
    }
    // Request TCC access only after Alpha has obtained explicit consent. These
    // calls also make the responsible terminal/launcher appear in Settings.
    if !CGPreflightScreenCaptureAccess() {
        if r.action == .open {
            _ = CGRequestScreenCaptureAccess()
            throw retryAfterGrant
        }
        throw screenDenied
    }
    if r.action == .open && !AXIsProcessTrusted() {
        let options = [kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary
        _ = AXIsProcessTrustedWithOptions(options)
        throw retryAfterGrant
    }
    guard AXIsProcessTrusted(), CGPreflightPostEventAccess() else { throw axDenied }
    let app = try await application(r)
    guard let bundle = r.app else { throw Failure("缺少应用 bundle ID。", code: "invalid_request") }
    let previous = Dictionary((r.previous ?? []).map { ($0.key, $0.id) }, uniquingKeysWith: { first, _ in first })
    var posted = false
    do {
        let shot: (frame: Frame, image: CGImage)
        if r.action.observes {
            shot = try await snapshot(app, bundle)
        } else {
            guard let f = r.frame, app.processIdentifier == f.pid else { throw stale }
            // A system notification can briefly take focus after a window
            // capture. Wait passively before checking pixels or posting input.
            let workspace = NSWorkspace.shared
            for _ in 0..<25 {
                try checkConnected()
                guard workspace.frontmostApplication?.bundleIdentifier == "com.apple.UserNotificationCenter" else { break }
                try await Task.sleep(nanoseconds: 200_000_000)
            }
            guard workspace.frontmostApplication?.processIdentifier == f.pid else {
                throw Failure("目标应用不在前台；请处理系统弹窗或切回目标应用，再 inspect 核对窗口。此次未发送输入。", code: "not_frontmost")
            }
            try fresh(f)
            // Compare identity and bounds as well as pixels. A text caret may be
            // in the opposite blink phase: wait briefly for the *same* pixels,
            // never relax the identity/geometry check or post a speculative key.
            var matched = false
            for pass in 0..<4 {
                try checkConnected()
                var observed = try await snapshot(app, bundle).frame
                observed.capturedAt = f.capturedAt
                if observed == f { matched = true; break }
                guard observed.windowId == f.windowId, observed.pid == f.pid,
                      observed.x == f.x, observed.y == f.y, observed.width == f.width,
                      observed.height == f.height, app.isActive else { throw stale }
                if pass < 3 { try await Task.sleep(nanoseconds: 170_000_000) }
            }
            guard matched else { throw stale }
            let targetElement = try r.target.map { try resolveTarget($0.key, f) }
            func screenPoint(_ px: Double, _ py: Double) throws -> CGPoint {
                guard px >= 0, py >= 0, px < Double(f.pixelWidth), py < Double(f.pixelHeight) else {
                    throw Failure("坐标不在截图内；请按图像左上角起算的像素坐标重试。", code: "invalid_request")
                }
                return CGPoint(x: f.x + (floor(px) + 0.5) * f.width / Double(f.pixelWidth),
                               y: f.y + (floor(py) + 0.5) * f.height / Double(f.pixelHeight))
            }
            func targetPoint() throws -> CGPoint {
                if let targetElement, let targetRect = try? axRect(targetElement) {
                    guard targetRect.width > 0, targetRect.height > 0 else { throw Failure("该元素没有可点击区域。", code: "invalid_target") }
                    let center = CGPoint(x: targetRect.midX, y: targetRect.midY)
                    guard CGRect(x: f.x, y: f.y, width: f.width, height: f.height).contains(center) else { throw covered }
                    return center
                }
                if targetElement != nil { throw Failure("该元素没有可操作区域；请改用截图像素坐标。", code: "invalid_target") }
                guard let x = r.x, let y = r.y else { throw Failure("缺少元素索引或坐标。", code: "invalid_request") }
                return try screenPoint(x, y)
            }
            // Direct AX operations must still be bound to the frontmost window
            // after resolving the path, including when no mouse event is posted.
            func checkTarget() throws {
                try fresh(f)
                try checkActive(app, f, requireBounds: true)
                try checkReadyForInput()
            }
            func focusTarget() throws {
                guard let targetElement else { return }
                try checkTarget()
                guard AXUIElementSetAttributeValue(targetElement, kAXFocusedAttribute as CFString, true as CFTypeRef) == .success else {
                    throw Failure("无法聚焦该控件；请点击后再输入。", code: "invalid_target")
                }
            }
            switch r.action {
            case .click, .move:
                // AXPress is only equivalent to a plain primary click.
                if r.action == .click, (r.button ?? .left) == .left, r.modifier == nil, r.holdMs == nil,
                   (r.count ?? 1) == 1, let targetElement, supports(targetElement, kAXPressAction) {
                    try checkTarget()
                    let result = AXUIElementPerformAction(targetElement, kAXPressAction as CFString)
                    // A timeout can mean the press was already handled. Do not replay it.
                    if result != .actionUnsupported {
                        posted = true
                        guard result == .success else { throw Failure("无法确认控件点击结果。", code: "input_failed") }
                        break
                    }
                }
                try postPointer(app, f, r, targetPoint(), expected: targetElement, posted: &posted)
            case .key:
                guard let raw = r.keySpec, let spec = try? parseKey(raw) else {
                    throw Failure("不支持的按键；例如 Return、super+c、a。", code: "invalid_request")
                }
                try focusTarget()
                try postKey(app, f, spec, expected: targetElement, holdMs: r.holdMs, posted: &posted)
            case .type:
                try focusTarget()
                try typeText(app, f, r.text ?? "", expected: targetElement, posted: &posted)
            case .scroll:
                let point = try targetPoint()
                guard let direction = r.direction else { throw Failure("缺少滚动方向。", code: "invalid_request") }
                try postScroll(app, f, point, direction, r.pages ?? 1, modifier: r.modifier, expected: targetElement, posted: &posted)
            case .drag:
                guard let x = r.x, let y = r.y, let tx = r.toX, let ty = r.toY else { throw Failure("缺少拖动坐标。", code: "invalid_request") }
                let start = try screenPoint(x, y), end = try screenPoint(tx, ty)
                try postPointer(app, f, r, start, end: end, posted: &posted)
            case .set:
                guard let targetElement else { throw Failure("set 需要元素索引。", code: "invalid_request") }
                var settable = DarwinBoolean(false)
                guard AXUIElementIsAttributeSettable(targetElement, kAXValueAttribute as CFString, &settable) == .success,
                      settable.boolValue else {
                    throw Failure("该控件不支持直接设值；请点击后输入。", code: "invalid_target")
                }
                try checkTarget()
                let err = AXUIElementSetAttributeValue(targetElement, kAXValueAttribute as CFString, (r.text ?? "") as CFTypeRef)
                posted = err == .success || err == .cannotComplete
                guard err == .success else { throw Failure("无法确认控件设值结果。", code: "invalid_target") }
            case .paste:
                try focusTarget()
                let board = NSPasteboard.general, original = board.changeCount
                let saved = savePasteboard()
                try checkTarget()
                guard board.changeCount == original else { throw Failure("剪贴板已变化，请重试。", code: "paste_failed") }
                let ownChange = board.declareTypes([.string], owner: nil)
                defer { if board.changeCount == ownChange { restorePasteboard(saved) } }
                guard board.setString(r.text ?? "", forType: .string) else { throw Failure("无法写入剪贴板。", code: "paste_failed") }
                try postKey(app, f, parseKey("super+v"), expected: targetElement, pasteboardChange: ownChange, posted: &posted)
                try await Task.sleep(nanoseconds: 400_000_000)
            case .apps, .open, .inspect:
                throw Failure("不是输入操作。", code: "invalid_request")
            }
            try checkConnected()
            shot = try await settled(app, bundle)
        }
        let ax = try axSnapshot(app, shot.frame, previous)
        var reply = try encodeReply(shot)
        reply.elements = ax.elements
        reply.truncated = ax.truncated
        if r.action == .open, NSWorkspace.shared.frontmostApplication?.processIdentifier != app.processIdentifier { throw focus }
        try write(reply)
    } catch {
        let detail = (error as? Failure)?.message ?? "桌面请求失败；请检查权限和桌面状态。"
        let code = (error as? Failure)?.code ?? "failed"
        throw Failure((posted ? "已发送部分或全部输入；请先 inspect 核对，勿重复发送。" : "") + detail, code: code)
    }
}
if #available(macOS 14.2, *) {
    // Keep the main thread free for AppKit while waiting for the next request.
    // The parent owns the per-call watchdog and closes stdin on cancellation.
    while let line = await Task.detached(operation: { readLine() }).value {
        do { try await run(request(line)) }
        catch let e as Failure { writeError(e) }
        catch { writeError(Failure("请求失败；请检查桌面状态后重试。")) }
    }
} else { writeError(Failure("需要 macOS 14.2 或更新版本，以及匹配的 Swift/系统 SDK。")) }
#else
writeError(Failure("此工具仅支持 macOS 14.2 或更新版本的本地图形桌面。"))
#endif
