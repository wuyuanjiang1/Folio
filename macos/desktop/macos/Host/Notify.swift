import AppKit
import Foundation
import UserNotifications

public typealias FolioNoticeCallback = @convention(c) (UnsafePointer<CChar>) -> Void
public typealias FolioNoticeCompletion = @convention(c) (UnsafeMutableRawPointer?, Int32) -> Void

private let folioNoticeClickEvent = "folio-notice-click"
private let maxNoticeTokenBytes = 128
let folioNoticeMaxTitleUnits = 80
let folioNoticeMaxBodyUnits = 256
private let noticeDeliveryQueue = DispatchQueue(label: "local.cloudreve.desktop.notice-delivery", qos: .utility)

func isOpaqueNoticeToken(_ value: String) -> Bool {
    let count = value.utf8.count
    guard count > 0 && count <= maxNoticeTokenBytes else { return false }
    return value.utf8.allSatisfy { byte in
        (byte >= 0x30 && byte <= 0x39) || (byte >= 0x41 && byte <= 0x5A) ||
            (byte >= 0x61 && byte <= 0x7A) || byte == 0x2D || byte == 0x5F
    }
}

func cleanNoticeText(_ value: String, maxUnits: Int) -> String {
    var cleaned = String.UnicodeScalarView()
    for scalar in value.unicodeScalars {
        if scalar.value == 0x0009 || scalar.value == 0x000A ||
            scalar.value == 0x2028 || scalar.value == 0x2029 {
            cleaned.append(" ")
        } else if scalar.value < 0x0020 || (scalar.value >= 0x007F && scalar.value <= 0x009F) {
            continue
        } else {
            cleaned.append(scalar)
        }
    }
    let normalized = String(cleaned)
        .split(whereSeparator: { $0.isWhitespace })
        .joined(separator: " ")
    guard normalized.utf16.count > maxUnits else { return normalized }
    // Slice on Character boundaries so UTF-16 limits never split a surrogate pair
    // or grapheme cluster; always finish with <= maxUnits UTF-16 code units.
    var result = ""
    result.reserveCapacity(maxUnits)
    for character in normalized {
        let next = result + String(character)
        if next.utf16.count > maxUnits { break }
        result = next
    }
    return result
}

func noticeUserInfo(token: String) -> [String: Any] {
    ["id": token]
}

func tokenFromUserInfo(_ userInfo: [AnyHashable: Any]) -> String? {
    guard let token = userInfo["id"] as? String, isOpaqueNoticeToken(token) else { return nil }
    return token
}

private func callbackJSON(event: String, id: String) -> String? {
    let payload: [String: String] = ["event": event, "id": id]
    guard let data = try? JSONSerialization.data(withJSONObject: payload) else { return nil }
    return String(data: data, encoding: .utf8)
}

// Called directly from Rust on the AppKit main thread. Never prompts for
// permission. Unbundled binaries have no valid bundle identifier and safely no-op.
@_cdecl("crfp_notice_register")
public func noticeRegister(_ callback: FolioNoticeCallback?) -> Int32 {
    guard Thread.isMainThread, let callback = callback else { return 0 }
    guard Bundle.main.bundleIdentifier != nil else { return 0 }
    let center = UNUserNotificationCenter.current()
    center.delegate = FolioNoticeCenterDelegate.shared
    FolioNoticeCenterDelegate.shared.onClick = callback
    return 1
}

// Called from background threads. Requests authorization ONLY when enable != 0
// (i.e. notification_permission command from the UI toggle). Never opens System Settings.
// Always invokes `done` exactly once with `context`.
@_cdecl("crfp_notice_permission")
public func noticePermission(
    _ enable: Int32,
    _ context: UnsafeMutableRawPointer?,
    _ done: @escaping FolioNoticeCompletion
) {
    guard Bundle.main.bundleIdentifier != nil else {
        done(context, 0)
        return
    }
    let center = UNUserNotificationCenter.current()
    center.getNotificationSettings { settings in
        switch settings.authorizationStatus {
        case .authorized, .provisional, .ephemeral:
            done(context, 1)
        case .notDetermined where enable != 0:
            center.requestAuthorization(options: [.alert]) { granted, _ in
                if granted {
                    done(context, 1)
                } else {
                    center.getNotificationSettings { latest in
                        switch latest.authorizationStatus {
                        case .authorized, .provisional, .ephemeral: done(context, 1)
                        default: done(context, 0)
                        }
                    }
                }
            }
        default:
            done(context, 0)
        }
    }
}

// Posts a system notification. Never requests permission. Accepts no paths,
// URLs or shell commands: token must be an opaque identifier, text is bounded.
// Always invokes `done` exactly once with `context`.
@_cdecl("crfp_notice_send")
public func noticeSend(
    _ title: UnsafePointer<CChar>,
    _ body: UnsafePointer<CChar>,
    _ token: UnsafePointer<CChar>,
    _ context: UnsafeMutableRawPointer?,
    _ done: @escaping FolioNoticeCompletion
) {
    guard Bundle.main.bundleIdentifier != nil else {
        done(context, 0)
        return
    }
    let rawToken = String(cString: token)
    guard isOpaqueNoticeToken(rawToken) else {
        done(context, 0)
        return
    }
    let cleanTitle = cleanNoticeText(String(cString: title), maxUnits: folioNoticeMaxTitleUnits)
    let cleanBody = cleanNoticeText(String(cString: body), maxUnits: folioNoticeMaxBodyUnits)
    guard !cleanTitle.isEmpty || !cleanBody.isEmpty else {
        done(context, 0)
        return
    }

    noticeDeliveryQueue.async {
        let center = UNUserNotificationCenter.current()
        center.getNotificationSettings { settings in
            switch settings.authorizationStatus {
            case .authorized, .provisional, .ephemeral:
                let content = UNMutableNotificationContent()
                content.title = cleanTitle.isEmpty ? "Folio 书匣" : cleanTitle
                content.body = cleanBody
                content.userInfo = noticeUserInfo(token: rawToken)
                content.threadIdentifier = "folio-transfer"
                let request = UNNotificationRequest(
                    identifier: "folio-notice-\(UUID().uuidString.lowercased())",
                    content: content,
                    trigger: nil
                )
                center.add(request) { error in
                    done(context, error == nil ? 1 : 0)
                }
            default:
                done(context, 0)
            }
        }
    }
}

private final class FolioNoticeCenterDelegate: NSObject, UNUserNotificationCenterDelegate {
    static let shared = FolioNoticeCenterDelegate()
    private let lock = NSLock()
    private var callback: FolioNoticeCallback?

    var onClick: FolioNoticeCallback? {
        get {
            lock.lock()
            defer { lock.unlock() }
            return callback
        }
        set {
            lock.lock()
            callback = newValue
            lock.unlock()
        }
    }

    func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        willPresent notification: UNNotification,
        withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void
    ) {
        completionHandler([.banner])
    }

    func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        didReceive response: UNNotificationResponse,
        withCompletionHandler completionHandler: @escaping () -> Void
    ) {
        defer { completionHandler() }
        guard response.actionIdentifier == UNNotificationDefaultActionIdentifier,
              let token = tokenFromUserInfo(response.notification.request.content.userInfo),
              let json = callbackJSON(event: folioNoticeClickEvent, id: token) else { return }
        NSApp.activate(ignoringOtherApps: true)
        json.withCString { pointer in
            self.onClick?(pointer)
        }
    }
}
