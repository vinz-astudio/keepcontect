import Foundation

#if canImport(AlarmKit)
import AlarmKit
import ActivityKit
import SwiftUI

/// Empty metadata: the probe alarm carries nothing personal.
@available(iOS 26.0, *)
struct KcAlarmProbeMetadata: AlarmMetadata {}
#endif

/// Device test for AlarmKit (decision 2026-12-16): can a KC-scheduled alarm
/// ring through Silent mode and Focus while the phone is locked and the app is
/// force-quit? This only schedules a one-shot test alarm on the user's own
/// request. It does not touch the alert ladder.
///
/// API checked against Apple's AlarmKit documentation (2026-12-16):
/// `AlarmManager.shared`, `requestAuthorization()`, `authorizationState`,
/// `AlarmManager.AlarmConfiguration.alarm(schedule:attributes:stopIntent:secondaryIntent:sound:)`,
/// `Alarm.Schedule.fixed(Date)`, `schedule(id:configuration:)`, `cancel(id:)`.
/// A widget extension is only required for countdown presentations; this
/// alarm has an alert state only.
enum KcAlarmProbe {
    private static let idKey = "kc.alarmProbe.id"
    private static let fireKey = "kc.alarmProbe.fireAt"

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

    /// Schedules one alarm `minutes` from now and replaces any earlier probe.
    static func schedule(minutes: Int) async throws -> Date {
        #if canImport(AlarmKit)
        if #available(iOS 26.0, *) {
            cancel()
            let fireAt = Date().addingTimeInterval(TimeInterval(max(1, min(minutes, 120)) * 60))
            let stop = AlarmButton(text: "我平安", textColor: .white, systemImageName: "checkmark.circle")
            let alert = AlarmPresentation.Alert(title: "KC 强提醒测试",
                                                stopButton: stop,
                                                secondaryButton: nil,
                                                secondaryButtonBehavior: nil)
            let attributes = AlarmAttributes<KcAlarmProbeMetadata>(
                presentation: AlarmPresentation(alert: alert),
                metadata: KcAlarmProbeMetadata(),
                tintColor: .orange)
            let configuration = AlarmManager.AlarmConfiguration<KcAlarmProbeMetadata>.alarm(
                schedule: .fixed(fireAt),
                attributes: attributes,
                stopIntent: nil,
                secondaryIntent: nil,
                sound: .default)
            let id = UUID()
            _ = try await AlarmManager.shared.schedule(id: id, configuration: configuration)
            UserDefaults.standard.set(id.uuidString, forKey: idKey)
            UserDefaults.standard.set(fireAt.timeIntervalSince1970, forKey: fireKey)
            return fireAt
        }
        #endif
        throw NSError(domain: "KcAlarmProbe", code: 1,
                      userInfo: [NSLocalizedDescriptionKey: "AlarmKit needs iOS 26 or later"])
    }

    static func cancel() {
        #if canImport(AlarmKit)
        if #available(iOS 26.0, *),
           let raw = UserDefaults.standard.string(forKey: idKey), let id = UUID(uuidString: raw) {
            try? AlarmManager.shared.cancel(id: id)
        }
        #endif
        UserDefaults.standard.removeObject(forKey: idKey)
        UserDefaults.standard.removeObject(forKey: fireKey)
    }

    /// Fire time of the pending probe in epoch milliseconds, if one is scheduled.
    static func pendingFireAtMs() -> Double? {
        let at = UserDefaults.standard.double(forKey: fireKey)
        return at > 0 ? at * 1000 : nil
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
