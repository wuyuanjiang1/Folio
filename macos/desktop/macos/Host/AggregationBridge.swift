import AppKit
import Foundation
import ServiceManagement

public typealias CloudreveFolderCallback = @convention(c) (UnsafePointer<CChar>) -> Void
public typealias FolioSendCallback = @convention(c) (UnsafePointer<CChar>) -> Void

private final class CloudreveFolderService: NSObject {
    static let shared = CloudreveFolderService()
    var onFolder: CloudreveFolderCallback?
    var onSend: FolioSendCallback?
    @objc(shareCloudreveFolder:userData:error:)
    func shareCloudreveFolder(_ pasteboard: NSPasteboard, userData: String?,
        error: AutoreleasingUnsafeMutablePointer<NSString?>) {
        guard let urls = pasteboard.readObjects(forClasses: [NSURL.self],
            options: [.urlReadingFileURLsOnly:true]) as? [URL],
            urls.count == 1, let url = urls.first, url.isFileURL,
            (try? url.resourceValues(forKeys: [.isDirectoryKey]).isDirectory) == true,
            let callback = onFolder else {
            error.pointee = "请选择一个本地文件夹。" as NSString
            return
        }
        url.path.withCString { callback($0) }
        NSApp.activate(ignoringOtherApps:true)
    }

    // Multi-select files/folders service: only hands candidate paths to the host;
    // the confirmation sheet decides whether anything is ever transmitted.
    @objc(sendWithFolio:userData:error:)
    func sendWithFolio(_ pasteboard: NSPasteboard, userData: String?,
        error: AutoreleasingUnsafeMutablePointer<NSString?>) {
        guard let urls = pasteboard.readObjects(forClasses: [NSURL.self],
            options: [.urlReadingFileURLsOnly:true]) as? [URL],
            !urls.isEmpty, urls.count <= 100,
            urls.allSatisfy({ $0.isFileURL && !$0.path.isEmpty }),
            let callback = onSend,
            let data = try? JSONSerialization.data(withJSONObject: urls.map { $0.path }),
            let json = String(data: data, encoding: .utf8) else {
            error.pointee = "请选择要发送的本地文件或文件夹（最多 100 项）。" as NSString
            return
        }
        json.withCString { callback($0) }
        NSApp.activate(ignoringOtherApps:true)
    }
}

// Called directly from Tauri's setup callback on the AppKit main thread.
@_cdecl("crfp_register_services")
public func registerServices(_ callback: CloudreveFolderCallback?) -> Int32 {
    guard Thread.isMainThread, let callback = callback else { return 0 }
    let provider = CloudreveFolderService.shared
    provider.onFolder = callback
    NSApp.servicesProvider = provider
    return SMAppService.mainApp.status == .enabled ? 1 : 0
}

@_cdecl("crfp_register_send_service")
public func registerSendService(_ callback: FolioSendCallback?) -> Int32 {
    guard Thread.isMainThread, let callback = callback else { return 0 }
    let provider = CloudreveFolderService.shared
    provider.onSend = callback
    NSApp.servicesProvider = provider
    return 1
}

private func perform(_ request: [String: Any]) throws -> Any {
    switch request["kind"] as? String {
    case "auto_start":
        if let enabled = request["enabled"] as? Bool {
            let login = SMAppService.mainApp
            if enabled {
                if login.status == .notRegistered { try login.register() }
                if login.status == .requiresApproval {
                    DispatchQueue.main.async { SMAppService.openSystemSettingsLoginItems() }
                }
            } else if login.status != .notRegistered {
                try login.unregister()
            }
        }
        return SMAppService.mainApp.status == .enabled
    default:
        throw CocoaError(.featureUnsupported)
    }
}

@_cdecl("crfp_host_call")
public func hostCall(_ input: UnsafePointer<CChar>) -> UnsafeMutablePointer<CChar>? {
    let response: [String: Any]
    do {
        let data = Data(String(cString: input).utf8)
        guard let request = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            throw CocoaError(.coderReadCorrupt)
        }
        response = ["value": try perform(request)]
    } catch {
        response = ["error": error.localizedDescription]
    }
    do {
        let data = try JSONSerialization.data(withJSONObject: response)
        return strdup(String(decoding: data, as: UTF8.self))
    } catch {
        return strdup("{\"error\":\"Cannot encode native bridge response\"}")
    }
}

@_cdecl("crfp_host_free")
public func hostFree(_ value: UnsafeMutablePointer<CChar>?) { free(value) }
