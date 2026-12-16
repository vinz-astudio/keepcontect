import UIKit
import Capacitor
import KcPassivePing

@UIApplicationMain
class AppDelegate: UIResponder, UIApplicationDelegate {

    var window: UIWindow?

    func application(_ application: UIApplication, didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]?) -> Bool {
        // Registered here rather than from the plugin's load(): a tap that cold-
        // starts the app is delivered the moment a notification delegate exists,
        // and anything later can miss it.
        KcPassiveBridge.registerNotificationTapCapture()
        #if canImport(AlarmKit)
        if #available(iOS 26.0, *) {
            KcStrongAlarm.stopIntentFactory = { KcAlarmStopIntent(alarmID: $0) }
            KcStrongAlarm.openIntentFactory = { KcAlarmOpenIntent(alarmID: $0) }
        }
        #endif
        return true
    }

    /// Silent pushes are how the server asks a suspended — or system-terminated
    /// — app whether its user is still active. iOS launches the app into the
    /// background to run this, which is why the guard needs no keepalive.
    ///
    /// ADR-0039: this delivery is best-effort. iOS may delay a silent push,
    /// coalesce several into one, or drop it entirely, so it is not guaranteed
    /// to arrive and the app may not wake at all. A silent push therefore never
    /// proves that coverage is healthy — its absence is `unknown`, not `fine`,
    /// and the server treats it that way.
    ///
    /// The completion handler must report whether anything arrived: iOS uses it
    /// to decide how generous the app's future wake budget should be, so
    /// claiming `.newData` every time would waste the budget we depend on.
    func application(
        _ application: UIApplication,
        didReceiveRemoteNotification userInfo: [AnyHashable: Any],
        fetchCompletionHandler completionHandler: @escaping (UIBackgroundFetchResult) -> Void
    ) {
        KcPassiveBridge.handleSilentPush { recorded in
            completionHandler(recorded ? .newData : .noData)
        }
    }

    func applicationWillResignActive(_ application: UIApplication) {
        // Sent when the application is about to move from active to inactive state. This can occur for certain types of temporary interruptions (such as an incoming phone call or SMS message) or when the user quits the application and it begins the transition to the background state.
        // Use this method to pause ongoing tasks, disable timers, and invalidate graphics rendering callbacks. Games should use this method to pause the game.
    }

    func applicationDidEnterBackground(_ application: UIApplication) {
        // Use this method to release shared resources, save user data, invalidate timers, and store enough application state information to restore your application to its current state in case it is terminated later.
        // If your application supports background execution, this method is called instead of applicationWillTerminate: when the user quits.
    }

    func applicationWillEnterForeground(_ application: UIApplication) {
        // Called as part of the transition from the background to the active state; here you can undo many of the changes made on entering the background.
    }

    func applicationDidBecomeActive(_ application: UIApplication) {
        KcPassiveBridge.retryPendingPushRevocations()
        // Restart any tasks that were paused (or not yet started) while the application was inactive. If the application was previously in the background, optionally refresh the user interface.
    }

    func applicationWillTerminate(_ application: UIApplication) {
        // Called when the application is about to terminate. Save data if appropriate. See also applicationDidEnterBackground:.
    }

    func application(_ app: UIApplication, open url: URL, options: [UIApplication.OpenURLOptionsKey: Any] = [:]) -> Bool {
        // Called when the app was launched with a url. Feel free to add additional processing here,
        // but if you want the App API to support tracking app url opens, make sure to keep this call
        return ApplicationDelegateProxy.shared.application(app, open: url, options: options)
    }

    func application(_ application: UIApplication, continue userActivity: NSUserActivity, restorationHandler: @escaping ([UIUserActivityRestoring]?) -> Void) -> Bool {
        // Called when the app was launched with an activity, including Universal Links.
        // Feel free to add additional processing here, but if you want the App API to support
        // tracking app url opens, make sure to keep this call
        return ApplicationDelegateProxy.shared.application(application, continue: userActivity, restorationHandler: restorationHandler)
    }

}

#if canImport(AlarmKit)
import AppIntents

/// The AlarmKit alarm's stop button (drawn as "X"). Human 2026-12-16: closing
/// the alarm is NOT 一切平安. It only stops the sound; KC then opens the
/// 「是否平安」 page the next time it is in front, and only the long press there
/// records 一切平安. Lives in the App target so App Intents metadata is
/// extracted; KcStrongAlarm gets it through stopIntentFactory.
@available(iOS 26.0, *)
struct KcAlarmStopIntent: LiveActivityIntent {
    static var title: LocalizedStringResource = "停止响铃"
    static var description = IntentDescription("停止 KC 的「是否平安」闹钟。不算报平安。")

    @Parameter(title: "Alarm ID")
    var alarmID: String

    init(alarmID: String) { self.alarmID = alarmID }
    init() { self.alarmID = "" }

    func perform() async throws -> some IntentResult {
        KcStrongAlarm.stop(alarmID: alarmID)
        return .result()
    }
}

/// The alarm's second button: stops the sound and opens KC on the 「是否平安」 page.
@available(iOS 26.0, *)
struct KcAlarmOpenIntent: LiveActivityIntent {
    static var title: LocalizedStringResource = "去确认平安"
    static var description = IntentDescription("打开 KC 的「是否平安」页面。")
    static var openAppWhenRun: Bool = true

    @Parameter(title: "Alarm ID")
    var alarmID: String

    init(alarmID: String) { self.alarmID = alarmID }
    init() { self.alarmID = "" }

    func perform() async throws -> some IntentResult {
        KcStrongAlarm.stop(alarmID: alarmID)
        return .result()
    }
}
#endif
