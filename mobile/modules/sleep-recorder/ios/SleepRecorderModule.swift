import AVFoundation
import ExpoModulesCore
import Network

// The app's side of the sleep recorder. The recording itself is in NightRecorder.swift: one recorder for the
// whole app, so it carries on whatever happens to the screens or the JavaScript.
public class SleepRecorderModule: Module {
  private let player = ClipPlayer()

  public func definition() -> ModuleDefinition {
    Name("SleepRecorder")

    // { recording, paused, id?, start?, room?, lastSound?, level? } (times are epoch ms, level is dBFS)
    Function("status") { () -> [String: Any] in
      return NightRecorder.shared.status()
    }

    // The folder holding one folder per night (file:// URL). Not included in iCloud backups.
    Function("directory") { () -> String in
      return try NightRecorder.root().absoluteString
    }

    AsyncFunction("requestPermission") { (promise: Promise) in
      AVAudioSession.sharedInstance().requestRecordPermission { granted in
        promise.resolve(granted)
      }
    }

    AsyncFunction("start") { (id: String, room: String, promise: Promise) in
      self.player.stop()
      NightRecorder.shared.start(id: id, room: room) { problem in
        if let problem = problem {
          promise.reject("E_SLEEP_START", problem)
        } else {
          promise.resolve(nil)
        }
      }
    }

    AsyncFunction("stop") { (promise: Promise) in
      NightRecorder.shared.stop {
        promise.resolve(nil)
      }
    }

    // Whether the phone is on Wi-Fi (not another phone's hotspot). Asks about the Wi-Fi radio itself, because
    // with Tailscale on, the current connection is a VPN whichever way it goes out.
    AsyncFunction("onWifi") { (promise: Promise) in
      let monitor = NWPathMonitor(requiredInterfaceType: .wifi)
      var answered = false
      monitor.pathUpdateHandler = { path in
        if answered { return }
        answered = true
        monitor.cancel()
        promise.resolve(path.status == .satisfied && !path.isExpensive)
      }
      monitor.start(queue: DispatchQueue(label: "lifelog.sleep.wifi"))
    }

    // Plays part of a file: from and to are seconds into it.
    AsyncFunction("play") { (url: URL, from: Double, to: Double, promise: Promise) in
      if NightRecorder.shared.isRecording {
        promise.reject("E_SLEEP_PLAY", "Stop recording before playing anything back.")
        return
      }
      self.player.play(url: url, from: from, to: to) { problem in
        if let problem = problem {
          promise.reject("E_SLEEP_PLAY", problem)
        } else {
          promise.resolve(nil)
        }
      }
    }

    AsyncFunction("stopPlaying") { (promise: Promise) in
      self.player.stop()
      promise.resolve(nil)
    }
  }
}

/// Plays one clip at a time, on the main thread.
private final class ClipPlayer {
  private var player: AVAudioPlayer?
  private var ending: DispatchWorkItem?

  func play(url: URL, from: Double, to: Double, done: @escaping (String?) -> Void) {
    DispatchQueue.main.async {
      self.halt()
      do {
        let session = AVAudioSession.sharedInstance()
        try session.setCategory(.playback, mode: .default, options: [])
        try session.setActive(true)
        let player = try AVAudioPlayer(contentsOf: url)
        player.currentTime = max(0, from)
        guard player.play() else {
          done("The recording couldn't be played.")
          return
        }
        self.player = player
        let ending = DispatchWorkItem { [weak self] in self?.halt() }
        self.ending = ending
        DispatchQueue.main.asyncAfter(deadline: .now() + max(0.5, to - from), execute: ending)
        done(nil)
      } catch {
        done(error.localizedDescription)
      }
    }
  }

  func stop() {
    DispatchQueue.main.async { self.halt() }
  }

  private func halt() {
    ending?.cancel()
    ending = nil
    guard let player = player else { return }
    player.stop()
    self.player = nil
    if !NightRecorder.shared.isRecording {
      try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
    }
  }
}
