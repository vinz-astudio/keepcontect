import Foundation

#if canImport(AlarmKit)
import AlarmKit
import ActivityKit
import AppIntents
import SwiftUI

/// Empty metadata: the alarm carries nothing personal.
@available(iOS 26.0, *)
struct KcAlarmProbeMetadata: AlarmMetadata {}
#endif

/// AlarmKit as the strong "是否平安" buffer (decisions 2026-12-16).
///
/// The alarm's "我平安" button is the person's own answer to "是否平安", so
/// it is recorded as 一切平安: the stop action posts a one-time, alarm-scoped
/// secret to `public.confirm_alarm_checkin` (migration 20261215174805). The
/// signed-in app armed that secret with `public.arm_alarm_checkin` before
/// scheduling. No user session is kept here.
///
/// The stop action type lives in the App target (AppDelegate.swift), where
/// App Intents metadata is extracted; it reaches this module through
/// `stopIntentFactory`.
///
/// API checked against Apple's AlarmKit documentation (2026-12-16):
/// `AlarmManager.shared`, `requestAuthorization()`, `authorizationState`,
/// `AlarmManager.AlarmConfiguration.alarm(schedule:attributes:stopIntent:secondaryIntent:sound:)`,
/// `Alarm.Schedule.fixed(Date)`, `schedule(id:configuration:)`, `cancel(id:)`,
/// `stop(id:)`. A widget extension is only required for countdowns.
public enum KcAlarmProbe {
    private static let idKey = "kc.alarmProbe.id"
    private static let fireKey = "kc.alarmProbe.fireAt"
    private static let capPrefix = "kc.alarmProbe.cap."
    private static let resultKey = "kc.alarmProbe.lastResult"

    /// Set by the App target: makes the stop intent for an alarm id.
    public static var stopIntentFactory: ((String) -> Any)?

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

    /// Schedules one alarm at `fireAt` and replaces any earlier one. The
    /// capability (secret + endpoint) is kept only for this alarm id.
    static func schedule(fireAt: Date, secret: String, supabaseUrl: String, anonKey: String) async throws -> Date {
        #if canImport(AlarmKit)
        if #available(iOS 26.0, *) {
            cancel()
            let stop = AlarmButton(text: "我平安", textColor: .white, systemImageName: "checkmark.circle")
            let alert = AlarmPresentation.Alert(title: "KC：你平安吗？",
                                                stopButton: stop,
                                                secondaryButton: nil,
                                                secondaryButtonBehavior: nil)
            let attributes = AlarmAttributes<KcAlarmProbeMetadata>(
                presentation: AlarmPresentation(alert: alert),
                metadata: KcAlarmProbeMetadata(),
                tintColor: .orange)
            let id = UUID()
            let stopIntent = stopIntentFactory?(id.uuidString) as? (any LiveActivityIntent)
            let configuration = AlarmManager.AlarmConfiguration<KcAlarmProbeMetadata>.alarm(
                schedule: .fixed(fireAt),
                attributes: attributes,
                stopIntent: stopIntent,
                secondaryIntent: nil,
                sound: .default)
            let defaults = UserDefaults.standard
            defaults.set(["secret": secret, "supabaseUrl": supabaseUrl, "anonKey": anonKey],
                         forKey: capPrefix + id.uuidString)
            do {
                _ = try await AlarmManager.shared.schedule(id: id, configuration: configuration)
            } catch {
                defaults.removeObject(forKey: capPrefix + id.uuidString)
                throw error
            }
            defaults.set(id.uuidString, forKey: idKey)
            defaults.set(fireAt.timeIntervalSince1970, forKey: fireKey)
            defaults.set(stopIntent == nil ? "排好了，但「我平安」没有接上 KC（停止动作缺失）" : nil, forKey: resultKey)
            return fireAt
        }
        #endif
        throw NSError(domain: "KcAlarmProbe", code: 1,
                      userInfo: [NSLocalizedDescriptionKey: "AlarmKit needs iOS 26 or later"])
    }

    static func cancel() {
        let defaults = UserDefaults.standard
        if let raw = defaults.string(forKey: idKey) {
            #if canImport(AlarmKit)
            if #available(iOS 26.0, *), let id = UUID(uuidString: raw) {
                try? AlarmManager.shared.cancel(id: id)
            }
            #endif
            defaults.removeObject(forKey: capPrefix + raw)
        }
        defaults.removeObject(forKey: idKey)
        defaults.removeObject(forKey: fireKey)
    }

    /// Runs from the alarm's stop action, also when KC is not open.
    /// Records the server's answer so the app can show it later.
    public static func confirm(alarmID: String) async {
        let defaults = UserDefaults.standard
        #if canImport(AlarmKit)
        if #available(iOS 26.0, *), let id = UUID(uuidString: alarmID) {
            try? AlarmManager.shared.stop(id: id)
        }
        #endif
        let stamp = ISO8601DateFormatter().string(from: Date())
        guard let cap = defaults.dictionary(forKey: capPrefix + alarmID) as? [String: String],
              let secret = cap["secret"], let base = cap["supabaseUrl"], let key = cap["anonKey"],
              let url = URL(string: base + "/rest/v1/rpc/confirm_alarm_checkin") else {
            defaults.set("\(stamp) 没有找到这次闹钟的确认凭据", forKey: resultKey)
            return
        }
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.timeoutInterval = 15
        request.setValue(key, forHTTPHeaderField: "apikey")
        request.setValue("Bearer " + key, forHTTPHeaderField: "Authorization")
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try? JSONSerialization.data(withJSONObject: ["_secret": secret])
        do {
            let (data, response) = try await URLSession.shared.data(for: request)
            let status = (response as? HTTPURLResponse)?.statusCode ?? 0
            let body = String(data: data, encoding: .utf8) ?? ""
            defaults.set("\(stamp) HTTP \(status) \(body.prefix(300))", forKey: resultKey)
            if status == 200 { defaults.removeObject(forKey: capPrefix + alarmID) }
        } catch {
            // Keep the capability: the app retries on its next start.
            defaults.set("\(stamp) 网络失败：\(error.localizedDescription)", forKey: resultKey)
        }
    }

    /// The app calls this on start: a stop that could not reach the server retries.
    static func retryPendingConfirm() async {
        let defaults = UserDefaults.standard
        guard let raw = defaults.string(forKey: idKey),
              defaults.dictionary(forKey: capPrefix + raw) != nil,
              let fireAt = pendingFireAtMs(), fireAt <= Date().timeIntervalSince1970 * 1000,
              (defaults.string(forKey: resultKey) ?? "").contains("网络失败") else { return }
        await confirm(alarmID: raw)
    }

    /// Fire time of the pending alarm in epoch milliseconds, if one is scheduled.
    static func pendingFireAtMs() -> Double? {
        let at = UserDefaults.standard.double(forKey: fireKey)
        return at > 0 ? at * 1000 : nil
    }

    static func lastResult() -> String? { UserDefaults.standard.string(forKey: resultKey) }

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
