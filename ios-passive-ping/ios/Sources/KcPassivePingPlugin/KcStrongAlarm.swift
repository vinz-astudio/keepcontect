import Foundation

#if canImport(AlarmKit)
import AlarmKit
import ActivityKit
import AppIntents
import SwiftUI

/// Empty metadata: the alarm carries nothing personal.
@available(iOS 26.0, *)
struct KcStrongAlarmMetadata: AlarmMetadata {}
#endif

/// AlarmKit alarm as Plan B for the strong "是否平安" buffer (human decisions 2026-12-16).
///
/// Countdown ("dead-man") design: whenever KC runs (app open, silent push, an
/// evidence upload) it asks the server when the next "是否平安" buffer would open
/// (`public.strong_alarm_ring_at`, migration 20261216130000) and moves the one
/// alarm to that time. If the device goes quiet, the alarm already scheduled
/// still rings.
///
/// Closing the alarm (the stop button, drawn as "X") only stops the sound. It is
/// NOT 一切平安. The alarm sends the person to the 「是否平安」 page in KC, where a
/// long press is the only answer that records 一切平安; that page calls `answer()`.
///
/// Native code holds only a read-only capability: it can read the ring time, not
/// record activity or confirm safety. The signed-in app armed it with
/// `public.arm_strong_alarm`.
///
/// API checked against Apple's AlarmKit documentation and sample (2026-12-16):
/// `AlarmManager.shared`, `authorizationState`, `requestAuthorization()`,
/// `alarms`, `schedule(id:configuration:)`, `cancel(id:)`, `stop(id:)`,
/// `Alarm.Schedule.fixed(Date)`, `secondaryButtonBehavior: .custom` with an intent
/// that has `openAppWhenRun`. Behaviour on a device is 未证 until tested.
public enum KcStrongAlarm {
    private enum Key {
        static let cap = "kc.strongAlarm.cap"
        static let id = "kc.strongAlarm.id"
        static let ringAt = "kc.strongAlarm.ringAt"
        static let firedAt = "kc.strongAlarm.firedAt"
        static let answeredAt = "kc.strongAlarm.answeredAt"
        static let testUntil = "kc.strongAlarm.testUntil"
        static let lastSync = "kc.strongAlarm.lastSync"
        static let lastStop = "kc.strongAlarm.lastStop"
    }
    /// After this long an unanswered ring no longer opens the page by itself.
    private static let askWindow: TimeInterval = 12 * 3600
    private static var defaults: UserDefaults { .standard }

    /// Set by the App target: the stop intent and the "open KC" intent for an alarm id.
    public static var stopIntentFactory: ((String) -> Any)?
    public static var openIntentFactory: ((String) -> Any)?

    static var isSupported: Bool {
        #if canImport(AlarmKit)
        if #available(iOS 26.0, *) { return true }
        #endif
        return false
    }

    /// "unsupported" | "notDetermined" | "denied" | "authorized" | "unknown"
    static func authorization() -> String {
        #if canImport(AlarmKit)
        if #available(iOS 26.0, *) { return label(AlarmManager.shared.authorizationState) }
        #endif
        return "unsupported"
    }

    static func requestAuthorization() async -> String {
        #if canImport(AlarmKit)
        if #available(iOS 26.0, *) {
            do { return label(try await AlarmManager.shared.requestAuthorization()) }
            catch { return "error: \(error.localizedDescription)" }
        }
        #endif
        return "unsupported"
    }

    // MARK: Capability

    /// Stores the read-only capability. Called by the signed-in app.
    static func configure(secret: String, supabaseUrl: String, anonKey: String) {
        defaults.set(["secret": secret, "supabaseUrl": supabaseUrl, "anonKey": anonKey], forKey: Key.cap)
    }

    /// Sign-out: no alarm and no capability remain on the device.
    static func clear() {
        cancelScheduled()
        for key in [Key.cap, Key.ringAt, Key.firedAt, Key.answeredAt, Key.testUntil, Key.lastSync, Key.lastStop] {
            defaults.removeObject(forKey: key)
        }
    }

    static var isConfigured: Bool { capability() != nil }

    private static func capability() -> (secret: String, url: URL, anonKey: String)? {
        guard let cap = defaults.dictionary(forKey: Key.cap) as? [String: String],
              let secret = cap["secret"], let base = cap["supabaseUrl"], let key = cap["anonKey"],
              let url = URL(string: base + "/rest/v1/rpc/strong_alarm_ring_at") else { return nil }
        return (secret, url, key)
    }

    // MARK: Countdown

    /// Asks the server for the ring time and moves the alarm. Safe to call often,
    /// from the foreground or from a background wake. Never throws.
    public static func refresh() async {
        guard let cap = capability() else { return }
        var request = URLRequest(url: cap.url)
        request.httpMethod = "POST"
        request.timeoutInterval = 15
        request.setValue(cap.anonKey, forHTTPHeaderField: "apikey")
        request.setValue("Bearer " + cap.anonKey, forHTTPHeaderField: "Authorization")
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try? JSONSerialization.data(withJSONObject: ["_secret": cap.secret])
        let stamp = ISO8601DateFormatter().string(from: Date())
        do {
            let (data, response) = try await URLSession.shared.data(for: request)
            let status = (response as? HTTPURLResponse)?.statusCode ?? 0
            guard status == 200,
                  let body = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
                // Keep the alarm that is already scheduled: that is the dead-man part.
                defaults.set("\(stamp) HTTP \(status)", forKey: Key.lastSync)
                return
            }
            guard body["ok"] as? Bool == true else {
                let reason = body["reason"] as? String ?? "?"
                defaults.set("\(stamp) \(reason)", forKey: Key.lastSync)
                if reason == "revoked" || reason == "unknown" { clear() }
                return
            }
            let ringAt = (body["ring_at_ms"] as? NSNumber).map { Date(timeIntervalSince1970: $0.doubleValue / 1000) }
            let result = await apply(ringAt: ringAt)
            defaults.set("\(stamp) \(result)", forKey: Key.lastSync)
        } catch {
            defaults.set("\(stamp) 网络失败：\(error.localizedDescription)", forKey: Key.lastSync)
        }
    }

    private static let refreshLock = NSLock()
    private static var lastBackgroundRefresh = Date.distantPast

    /// After an evidence upload: the server deadline just moved. At most one
    /// call per minute, so a burst of uploads costs one request.
    static func refreshAfterEvidence() {
        refreshLock.lock()
        let due = Date().timeIntervalSince(lastBackgroundRefresh) > 60
        if due { lastBackgroundRefresh = Date() }
        refreshLock.unlock()
        guard due, isConfigured else { return }
        Task { await refresh() }
    }

    /// Moves the one alarm to `ringAt`. Returns a short diagnostic.
    static func apply(ringAt: Date?) async -> String {
        let now = Date()
        rollFired(now: now)
        if defaults.double(forKey: Key.testUntil) > now.timeIntervalSince1970 { return "test alarm kept" }
        if isRinging() { return "ringing; kept" }
        guard var target = ringAt else {
            cancelScheduled()
            return "no buffer; cancelled"
        }
        let scheduled = defaults.double(forKey: Key.ringAt)
        if target <= now {
            // The buffer is already due (an open alert). Ring once for it, now,
            // unless this ring time already rang or was answered.
            let handled = max(defaults.double(forKey: Key.firedAt), defaults.double(forKey: Key.answeredAt))
            if target.timeIntervalSince1970 <= handled + 1 { return "due; already rang" }
            target = now.addingTimeInterval(5)
        }
        if scheduled > now.timeIntervalSince1970, abs(scheduled - target.timeIntervalSince1970) < 30 {
            return "unchanged"
        }
        do {
            try await schedule(at: target)
            return "scheduled"
        } catch {
            return "schedule failed: \(error.localizedDescription)"
        }
    }

    /// Device test: one ring in `seconds`, kept until it has rung.
    static func test(seconds: Double) async throws {
        let at = Date().addingTimeInterval(max(30, min(seconds, 3600)))
        rollFired(now: Date())
        try await schedule(at: at)
        defaults.set(at.timeIntervalSince1970 + 60, forKey: Key.testUntil)
    }

    private static func schedule(at fireAt: Date) async throws {
        #if canImport(AlarmKit)
        if #available(iOS 26.0, *) {
            guard AlarmManager.shared.authorizationState == .authorized else {
                throw NSError(domain: "KcStrongAlarm", code: 2,
                              userInfo: [NSLocalizedDescriptionKey: "AlarmKit not authorized"])
            }
            cancelScheduled()
            let id = UUID()
            let stop = AlarmButton(text: "停止响铃", textColor: .white, systemImageName: "stop.circle")
            let open = AlarmButton(text: "去确认平安", textColor: .white, systemImageName: "hand.raised.fill")
            let openIntent = openIntentFactory?(id.uuidString) as? (any LiveActivityIntent)
            let alert: AlarmPresentation.Alert
            if openIntent != nil {
                alert = AlarmPresentation.Alert(title: "KC：你平安吗？",
                                                stopButton: stop,
                                                secondaryButton: open,
                                                secondaryButtonBehavior: .custom)
            } else {
                alert = AlarmPresentation.Alert(title: "KC：你平安吗？",
                                                stopButton: stop,
                                                secondaryButton: nil,
                                                secondaryButtonBehavior: nil)
            }
            let attributes = AlarmAttributes<KcStrongAlarmMetadata>(
                presentation: AlarmPresentation(alert: alert),
                metadata: KcStrongAlarmMetadata(),
                tintColor: .orange)
            let configuration = AlarmManager.AlarmConfiguration<KcStrongAlarmMetadata>.alarm(
                schedule: .fixed(fireAt),
                attributes: attributes,
                stopIntent: stopIntentFactory?(id.uuidString) as? (any LiveActivityIntent),
                secondaryIntent: openIntent,
                sound: .default)
            _ = try await AlarmManager.shared.schedule(id: id, configuration: configuration)
            defaults.set(id.uuidString, forKey: Key.id)
            defaults.set(fireAt.timeIntervalSince1970, forKey: Key.ringAt)
            return
        }
        #endif
        throw NSError(domain: "KcStrongAlarm", code: 1,
                      userInfo: [NSLocalizedDescriptionKey: "AlarmKit needs iOS 26 or later"])
    }

    /// Cancels the scheduled alarm. A ringing alarm is left alone.
    private static func cancelScheduled() {
        if let raw = defaults.string(forKey: Key.id) {
            #if canImport(AlarmKit)
            if #available(iOS 26.0, *), let id = UUID(uuidString: raw), !isRinging() {
                try? AlarmManager.shared.cancel(id: id)
            }
            #endif
        }
        if defaults.double(forKey: Key.ringAt) > Date().timeIntervalSince1970 {
            defaults.removeObject(forKey: Key.id)
            defaults.removeObject(forKey: Key.ringAt)
        }
    }

    /// A scheduled time that has passed becomes "fired": it rang, or should have.
    private static func rollFired(now: Date) {
        let ringAt = defaults.double(forKey: Key.ringAt)
        guard ringAt > 0, ringAt <= now.timeIntervalSince1970 else { return }
        defaults.set(max(ringAt, defaults.double(forKey: Key.firedAt)), forKey: Key.firedAt)
        defaults.removeObject(forKey: Key.ringAt)
    }

    static func isRinging() -> Bool {
        #if canImport(AlarmKit)
        if #available(iOS 26.0, *) {
            return ((try? AlarmManager.shared.alarms) ?? []).contains { $0.state == .alerting }
        }
        #endif
        return false
    }

    // MARK: Answer

    /// The stop button ("X"): stops the sound only. Not 一切平安 (human 2026-12-16).
    public static func stop(alarmID: String) {
        #if canImport(AlarmKit)
        if #available(iOS 26.0, *), let id = UUID(uuidString: alarmID) {
            try? AlarmManager.shared.stop(id: id)
        }
        #endif
        defaults.set(Date().timeIntervalSince1970, forKey: Key.lastStop)
        rollFired(now: Date())
    }

    /// The 「是否平安」 page after the long press recorded 一切平安: stop any ringing
    /// alarm and mark every ring up to now as answered.
    static func answer() {
        #if canImport(AlarmKit)
        if #available(iOS 26.0, *) {
            for alarm in (try? AlarmManager.shared.alarms) ?? [] where alarm.state == .alerting {
                try? AlarmManager.shared.stop(id: alarm.id)
            }
        }
        #endif
        let now = Date()
        rollFired(now: now)
        defaults.set(now.timeIntervalSince1970, forKey: Key.answeredAt)
        defaults.removeObject(forKey: Key.testUntil)
    }

    /// For the web layer: what to show and whether the 「是否平安」 page must open.
    static func status() -> [String: Any] {
        let now = Date()
        rollFired(now: now)
        let ringing = isRinging()
        let fired = defaults.double(forKey: Key.firedAt)
        let answered = defaults.double(forKey: Key.answeredAt)
        let unanswered = fired > answered && now.timeIntervalSince1970 - fired < askWindow
        var status: [String: Any] = [
            "supported": isSupported,
            "authorization": authorization(),
            "configured": isConfigured,
            "ringing": ringing,
            "askPending": ringing || unanswered,
        ]
        let ringAt = defaults.double(forKey: Key.ringAt)
        if ringAt > 0 { status["ringAt"] = ringAt * 1000 }
        if fired > 0 { status["lastRingAt"] = fired * 1000 }
        if let sync = defaults.string(forKey: Key.lastSync) { status["lastSync"] = sync }
        return status
    }

    #if canImport(AlarmKit)
    @available(iOS 26.0, *)
    private static func label(_ state: AlarmManager.AuthorizationState) -> String {
        switch state {
        case .authorized: return "authorized"
        case .denied: return "denied"
        case .notDetermined: return "notDetermined"
        @unknown default: return "unknown"
        }
    }
    #endif
}
