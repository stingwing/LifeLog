import CoreMotion
import ExpoModulesCore

// Reads the iPhone's own activity detection (Core Motion). iOS records it continuously in the background
// using the motion co-processor and keeps the last 7 days, so the app only has to ask now and then.
// The first query shows the "Motion & Fitness" permission prompt (NSMotionUsageDescription in app.json).
public class MotionActivityModule: Module {
  private let manager = CMMotionActivityManager()
  private let queue = OperationQueue()

  public func definition() -> ModuleDefinition {
    Name("MotionActivity")

    Function("isAvailable") { () -> Bool in
      return CMMotionActivityManager.isActivityAvailable()
    }

    Function("authorizationStatus") { () -> String in
      switch CMMotionActivityManager.authorizationStatus() {
      case .notDetermined: return "notDetermined"
      case .restricted: return "restricted"
      case .denied: return "denied"
      case .authorized: return "authorized"
      @unknown default: return "notDetermined"
      }
    }

    // from / to are epoch milliseconds. Resolves to [{ start, type, confidence }], oldest first, where type is
    // the most specific thing iOS reported and confidence is 0 (low), 1 (medium) or 2 (high).
    AsyncFunction("query") { (from: Double, to: Double, promise: Promise) in
      guard CMMotionActivityManager.isActivityAvailable() else {
        promise.resolve([[String: Any]]())
        return
      }
      let start = Date(timeIntervalSince1970: from / 1000)
      let end = Date(timeIntervalSince1970: to / 1000)
      self.manager.queryActivityStarting(from: start, to: end, to: self.queue) { activities, error in
        if let error = error {
          promise.reject("E_MOTION_QUERY", error.localizedDescription)
          return
        }
        let list: [[String: Any]] = (activities ?? []).map { a in
          return [
            "start": a.startDate.timeIntervalSince1970 * 1000,
            "type": MotionActivityModule.kind(a),
            "confidence": a.confidence.rawValue,
          ]
        }
        promise.resolve(list)
      }
    }
  }

  // Several flags can be set at once (e.g. automotive and stationary at a red light); prefer the most telling.
  private static func kind(_ a: CMMotionActivity) -> String {
    if a.cycling { return "cycling" }
    if a.running { return "running" }
    if a.automotive { return "automotive" }
    if a.walking { return "walking" }
    if a.stationary { return "stationary" }
    return "unknown"
  }
}
