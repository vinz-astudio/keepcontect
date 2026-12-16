import Foundation
import UIKit
import UserNotifications

final class NotificationTap: NSObject, UNUserNotificationCenterDelegate {
    static let shared = NotificationTap()
    static let pendingNotification = Notification.Name("kc.notificationActionPending")
    private static let storageKey = "kc.passive.launchNotifKind"
    private static let safeAckKey = "kc.passive.launchAckSafe"
    private let defaults = UserDefaults.standard

    func register() {
        let center = UNUserNotificationCenter.current()
        center.delegate = self
        // Human 2026-12-16: a strong notification only brings the person to the
        // 「是否平安」 page; only the long press there is 一切平安. So the category
        // keeps its id (push-dispatch sends it) but has no one-tap "一切安好".
        let category = UNNotificationCategory(identifier: "KC_CARE_CHECKIN", actions: [], intentIdentifiers: [], options: [])
        center.setNotificationCategories([category])
    }
    func configure(recipientUserId: String, pushBindingId: String?, revokeSecret: String?, supabaseUrl: String?, anonKey: String?, legacyToken: String?) -> String? {
        if !NotificationActionQueue.shared.accepts(recipientUserId: recipientUserId) { clear() }
        return NotificationActionQueue.shared.configure(recipientUserId: recipientUserId, pushBindingId: pushBindingId,
            revokeSecret: revokeSecret, supabaseUrl: supabaseUrl, anonKey: anonKey, legacyToken: legacyToken)
    }
    func clear() {
        NotificationActionQueue.shared.clear()
        defaults.removeObject(forKey: Self.storageKey)
        defaults.removeObject(forKey: Self.safeAckKey)
        NotifyFeed.resetCursor()
        UNUserNotificationCenter.current().removeAllPendingNotificationRequests()
        UNUserNotificationCenter.current().removeAllDeliveredNotifications()
        UIApplication.shared.unregisterForRemoteNotifications()
    }
    /// Legacy intent is navigation only; it cannot authorize confirmation.
    func consume() -> [String: Any] {
        let kind = defaults.string(forKey: Self.storageKey) ?? ""
        defaults.removeObject(forKey: Self.storageKey)
        defaults.removeObject(forKey: Self.safeAckKey)
        return ["kind": kind, "ackSafe": false]
    }
    func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse, withCompletionHandler completionHandler: @escaping () -> Void) {
        defer { completionHandler() }
        guard response.actionIdentifier != UNNotificationDismissActionIdentifier else { return }
        let info = response.notification.request.content.userInfo
        if let metadata = NotificationActionQueue.metadata(info) {
            guard NotificationActionQueue.shared.accepts(recipientUserId: metadata["recipientUserId"] as? String) else { return }
            // Any tap opens the page; a tap is never an acknowledgement.
            if NotificationActionQueue.shared.append(userInfo: info, action: "open") {
                NotificationCenter.default.post(name: Self.pendingNotification, object: nil)
            }
        } else {
            // Old payloads may open the UI, but never become an acknowledgement.
            defaults.set((info["kind"] as? String) ?? (info["notifKind"] as? String) ?? "", forKey: Self.storageKey)
        }
    }
    func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification, withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void) {
        let metadata = NotificationActionQueue.metadata(notification.request.content.userInfo)
        let allowed = NotificationActionQueue.shared.accepts(recipientUserId: metadata?["recipientUserId"] as? String)
        completionHandler(allowed ? [.banner, .sound, .list] : [])
    }
}
