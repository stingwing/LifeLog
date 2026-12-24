import AVFoundation
import CryptoKit
import Foundation
import SoundAnalysis
import UIKit

/// Records a night. In <Application Support>/sleep/<night id>/ it writes:
///  - night.jsonl: what happened, one JSON object per line (the format is described in shared/sleep.ts)
///  - 000.m4a, 001.m4a…: the sound itself, in 5-minute files, so a crash loses at most the last one
/// Everything is saved as it happens, and nothing here needs the app's JavaScript to be running.
///
/// All state belongs to the `work` queue. Nothing running on `work` may wait for the main thread:
/// `appWillClose` waits the other way round.
final class NightRecorder: NSObject {
  static let shared = NightRecorder()

  private static let segmentSeconds = 300.0
  /// Don't start a night with less free space than this: a night is about 230 MB.
  private static let minimumFreeBytes: Int64 = 600_000_000
  /// Stop a night, tidily, before the phone fills up.
  private static let stopFreeBytes: Int64 = 150_000_000

  /// The sounds we look for: kept from 20% sure, so the rules in shared/sleep.ts can be tuned later.
  private static let wanted: Set<String> = [
    "snoring", "breathing", "sigh", "gasp", "cough", "sneeze", "speech", "whispering", "shout", "laughter",
  ]
  /// Steady sounds that would fill the log all night.
  private static let ignored: Set<String> = [
    "silence", "air_conditioner", "mechanical_fan", "vacuum_cleaner", "white_noise", "pink_noise", "wind", "rain",
  ]

  private let work = DispatchQueue(label: "lifelog.sleep.recorder")
  private var watchdog: DispatchSourceTimer?

  // The night being recorded.
  private var nightId: String?
  private var room = ""
  private var nightStart: Int64 = 0
  private var folder: URL?
  private var log: FileHandle?
  private var stopping = false
  private var nextSegment = 0

  // The current run of the microphone. A night has several if it's interrupted.
  private var engine: AVAudioEngine?
  private var analyzer: SNAudioStreamAnalyzer?
  private var listener: Listener?
  private var rate = 0.0
  /// Frames received in this run, and the time (epoch ms) of the first one.
  private var frames: Int64 = 0
  private var runStart: Double?
  private var lastSound = Date.distantPast

  // The audio file being written.
  private var file: AVAudioFile?
  private var fileURL: URL?
  private var fileStart = 0.0
  private var fileFrames: Int64 = 0

  // Loudness: the second being added up, and the finished seconds not yet in the log.
  private var sumOfSquares = 0.0
  private var summed = 0
  private var levels: [Int] = []
  private var levelsStart = 0.0
  private var secondsDone = 0
  private var lastLevel: Int?

  private override init() {
    super.init()
    let center = NotificationCenter.default
    center.addObserver(self, selector: #selector(interrupted(_:)), name: AVAudioSession.interruptionNotification, object: nil)
    center.addObserver(self, selector: #selector(engineChanged(_:)), name: .AVAudioEngineConfigurationChange, object: nil)
    center.addObserver(self, selector: #selector(audioReset), name: AVAudioSession.mediaServicesWereResetNotification, object: nil)
    center.addObserver(self, selector: #selector(appWillClose), name: UIApplication.willTerminateNotification, object: nil)
  }

  // MARK: - Used by the module

  /// The folder for all nights, kept out of iCloud and computer backups.
  static func root() throws -> URL {
    let support = try FileManager.default.url(for: .applicationSupportDirectory, in: .userDomainMask, appropriateFor: nil, create: true)
    var root = support.appendingPathComponent("sleep", isDirectory: true)
    try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
    var values = URLResourceValues()
    values.isExcludedFromBackup = true
    try root.setResourceValues(values)
    return root
  }

  var isRecording: Bool {
    return work.sync { nightId != nil }
  }

  func status() -> [String: Any] {
    return work.sync {
      guard let id = nightId else { return ["recording": false, "paused": false] }
      var s: [String: Any] = ["recording": true, "paused": engine == nil, "id": id, "start": Double(nightStart), "room": room]
      if lastSound != Date.distantPast { s["lastSound"] = (lastSound.timeIntervalSince1970 * 1000).rounded() }
      if let level = lastLevel { s["level"] = level }
      return s
    }
  }

  /// Starts a night. Calls back with what went wrong, or nil.
  func start(id: String, room: String, done: @escaping (String?) -> Void) {
    work.async {
      if self.nightId != nil { return done("Already recording.") }
      if id.range(of: "^[0-9]{13}-[0-9a-f]{8}$", options: .regularExpression) == nil { return done("Bad night id.") }
      if AVAudioSession.sharedInstance().recordPermission != .granted { return done("LifeLog isn't allowed to use the microphone.") }
      do {
        let root = try NightRecorder.root()
        if let free = NightRecorder.freeBytes(root), free < NightRecorder.minimumFreeBytes {
          return done("Not enough free space on this phone for a night (it needs about 600 MB free).")
        }
        let folder = root.appendingPathComponent(id, isDirectory: true)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        let logURL = folder.appendingPathComponent("night.jsonl")
        guard FileManager.default.createFile(atPath: logURL.path, contents: nil) else {
          return done("Couldn't create the night's log.")
        }
        self.log = try FileHandle(forWritingTo: logURL)
        self.folder = folder
        self.nightId = id
        self.room = room
        self.nightStart = NightRecorder.now()
        self.nextSegment = 0
        self.stopping = false
        self.lastSound = Date.distantPast
        self.lastLevel = nil
        self.write(["k": "start", "ts": self.nightStart, "id": id, "room": room, "v": 1])
        do {
          try self.startRun()
        } catch {
          self.forget()
          try? FileManager.default.removeItem(at: folder)
          return done("The microphone couldn't be started: \(error.localizedDescription)")
        }
        self.startWatchdog()
        done(nil)
      } catch {
        self.forget()
        done(error.localizedDescription)
      }
    }
  }

  /// Ends the night. Calls back once everything is saved.
  func stop(done: @escaping () -> Void) {
    work.async {
      guard self.nightId != nil, !self.stopping else { return done() }
      self.stopping = true
      self.endRun()
      // The classifier's last results arrive on `work` as endRun finishes, so close the log after them.
      self.work.async {
        self.endNight(why: nil)
        done()
      }
    }
  }

  // MARK: - The night

  private func endNight(why: String?) {
    var line: [String: Any] = ["k": "end", "ts": NightRecorder.now()]
    if let why = why { line["why"] = why }
    write(line)
    forget()
  }

  private func forget() {
    watchdog?.cancel()
    watchdog = nil
    try? log?.close()
    log = nil
    nightId = nil
    folder = nil
    stopping = false
    try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
  }

  private func pause(_ why: String) {
    guard nightId != nil, !stopping, engine != nil else { return }
    endRun()
    write(["k": "stop", "ts": NightRecorder.now(), "why": why])
  }

  /// Tries to carry on after a pause. If it can't yet (still on a call), the watchdog tries again.
  private func resume() {
    guard nightId != nil, !stopping, engine == nil else { return }
    do {
      try startRun()
      write(["k": "run", "ts": NightRecorder.now()])
    } catch {
      // Not yet.
    }
  }

  private func startWatchdog() {
    let timer = DispatchSource.makeTimerSource(queue: work)
    timer.schedule(deadline: .now() + 15, repeating: 15)
    timer.setEventHandler { [weak self] in
      guard let self = self, self.nightId != nil, !self.stopping else { return }
      if self.engine == nil {
        self.resume()
      } else if Date().timeIntervalSince(self.lastSound) > 12 {
        self.pause("no sound from the microphone")
        self.resume()
      }
    }
    watchdog = timer
    timer.resume()
  }

  // MARK: - The microphone

  private func startRun() throws {
    let session = AVAudioSession.sharedInstance()
    // Mixing means your alarm, or music from another app, still plays. No Bluetooth option, so it's always the
    // phone's own microphone.
    try session.setCategory(.playAndRecord, mode: .measurement, options: [.mixWithOthers, .defaultToSpeaker])
    try? session.setAllowHapticsAndSystemSoundsDuringRecording(true)
    try session.setActive(true)

    let engine = AVAudioEngine()
    let input = engine.inputNode
    let format = input.outputFormat(forBus: 0)
    guard format.sampleRate > 0, format.channelCount > 0 else {
      throw NSError(domain: "NightRecorder", code: 1, userInfo: [NSLocalizedDescriptionKey: "the microphone is in use"])
    }

    let request = try SNClassifySoundRequest(classifierIdentifier: .version1)
    request.windowDuration = CMTime(seconds: 3, preferredTimescale: 48_000)
    request.overlapFactor = 0.5
    let analyzer = SNAudioStreamAnalyzer(format: format)
    let listener = Listener { [weak self] source, start, length, sounds in
      self?.work.async { self?.heard(source, start: start, length: length, sounds: sounds) }
    }
    try analyzer.add(request, withObserver: listener)

    input.installTap(onBus: 0, bufferSize: 8192, format: format) { [weak self, weak engine] buffer, _ in
      let arrived = Date()
      guard let self = self else { return }
      self.work.async {
        // Ignore the last buffers of a run that has ended.
        guard let engine = engine, engine === self.engine else { return }
        autoreleasepool { self.take(buffer, arrived: arrived) }
      }
    }
    engine.prepare()
    do {
      try engine.start()
    } catch {
      input.removeTap(onBus: 0)
      throw error
    }

    self.engine = engine
    self.analyzer = analyzer
    self.listener = listener
    rate = format.sampleRate
    frames = 0
    runStart = nil
    sumOfSquares = 0
    summed = 0
    levels = []
    secondsDone = 0
    lastSound = Date()
  }

  private func endRun() {
    guard let engine = engine else { return }
    engine.inputNode.removeTap(onBus: 0)
    engine.stop()
    self.engine = nil
    analyzer?.completeAnalysis()
    analyzer = nil
    writeLevels()
    closeSegment()
  }

  private func take(_ buffer: AVAudioPCMBuffer, arrived: Date) {
    guard nightId != nil, buffer.frameLength > 0 else { return }
    lastSound = arrived
    let began: Double
    if let runStart = runStart {
      began = runStart + Double(frames) / rate * 1000
    } else {
      began = arrived.timeIntervalSince1970 * 1000 - Double(buffer.frameLength) / rate * 1000
      runStart = began
      listener?.runStart = began
      levelsStart = began
    }

    do {
      if file == nil { try openSegment(at: began, format: buffer.format) }
      try file?.write(from: buffer)
      fileFrames += Int64(buffer.frameLength)
    } catch {
      closeSegment()
      write(["k": "note", "ts": NightRecorder.now(), "why": "audio file: \(error.localizedDescription)"])
    }
    analyzer?.analyze(buffer, atAudioFramePosition: frames)
    measure(buffer)
    frames += Int64(buffer.frameLength)

    if Double(fileFrames) / rate >= NightRecorder.segmentSeconds {
      closeSegment()
      if let folder = folder, let free = NightRecorder.freeBytes(folder), free < NightRecorder.stopFreeBytes, !stopping {
        stopping = true
        endRun()
        work.async { self.endNight(why: "the phone ran out of space") }
      }
    }
  }

  // MARK: - Audio files

  private func openSegment(at start: Double, format: AVAudioFormat) throws {
    guard let folder = folder else { return }
    let url = folder.appendingPathComponent(String(format: "%03d.m4a", nextSegment))
    let settings: [String: Any] = [
      AVFormatIDKey: Int(kAudioFormatMPEG4AAC),
      AVSampleRateKey: format.sampleRate,
      AVNumberOfChannelsKey: Int(format.channelCount),
      AVEncoderBitRateKey: 64_000,
    ]
    file = try AVAudioFile(forWriting: url, settings: settings, commonFormat: format.commonFormat, interleaved: format.isInterleaved)
    fileURL = url
    fileStart = start
    fileFrames = 0
  }

  /// Finishes the current audio file and notes it in the log, with a hash so the server can check its copy.
  private func closeSegment() {
    guard file != nil, let url = fileURL else { return }
    autoreleasepool {
      if #available(iOS 18.0, *) { file?.close() }
      file = nil // before iOS 18, letting go of it is what finishes the file
    }
    fileURL = nil
    let n = nextSegment
    nextSegment += 1
    guard fileFrames > 0, let data = try? Data(contentsOf: url) else { return }
    let sha = SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
    write([
      "k": "seg", "n": n, "ts": Int64(fileStart), "ms": Int64(Double(fileFrames) / rate * 1000),
      "bytes": data.count, "sha": sha,
    ])
  }

  // MARK: - What's in the sound

  /// Adds up loudness, second by second.
  private func measure(_ buffer: AVAudioPCMBuffer) {
    guard let samples = buffer.floatChannelData?[0] else { return }
    let step = buffer.stride
    let perSecond = Int(rate)
    for i in 0..<Int(buffer.frameLength) {
      let v = Double(samples[i * step])
      sumOfSquares += v * v
      summed += 1
      if summed >= perSecond {
        let db = 10 * log10(max(sumOfSquares / Double(summed), 1e-12))
        lastLevel = Int(db.rounded())
        if levels.isEmpty, let runStart = runStart { levelsStart = runStart + Double(secondsDone) * 1000 }
        levels.append(Int(db.rounded()))
        secondsDone += 1
        sumOfSquares = 0
        summed = 0
        if levels.count >= 10 { writeLevels() }
      }
    }
  }

  private func writeLevels() {
    if levels.isEmpty { return }
    write(["k": "lvl", "ts": Int64(levelsStart), "db": levels])
    levels = []
  }

  private func heard(_ listener: Listener, start: Double, length: Double, sounds: [String: Double]) {
    guard nightId != nil, let runStart = listener.runStart, start.isFinite, length.isFinite else { return }
    var kept: [String: Int] = [:]
    for (name, confidence) in sounds {
      let wanted = NightRecorder.wanted.contains(name)
      if wanted ? confidence >= 0.2 : (confidence >= 0.5 && !NightRecorder.ignored.contains(name)) {
        kept[name] = Int((confidence * 100).rounded())
      }
    }
    if kept.isEmpty { return }
    write(["k": "det", "ts": Int64(runStart + start * 1000), "ms": Int64(length * 1000), "c": kept])
  }

  // MARK: - Interruptions (all arrive on other threads)

  @objc private func interrupted(_ note: Notification) {
    guard let raw = note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt,
          let type = AVAudioSession.InterruptionType(rawValue: raw) else { return }
    if type == .began {
      work.async { self.pause("interrupted by another app or a call") }
    } else {
      work.asyncAfter(deadline: .now() + 0.5) { self.resume() }
    }
  }

  /// The microphone's format or route changed; the engine has stopped itself and needs starting again.
  @objc private func engineChanged(_ note: Notification) {
    let changed = note.object as? AVAudioEngine
    work.async {
      guard let engine = self.engine, changed === engine else { return }
      self.pause("the microphone changed")
      self.resume()
    }
  }

  @objc private func audioReset() {
    work.async {
      self.pause("iOS restarted its audio system")
      self.resume()
    }
  }

  /// The app is being closed: save what there is.
  @objc private func appWillClose() {
    work.sync {
      guard nightId != nil else { return }
      stopping = true
      endRun()
      endNight(why: "the app was closed")
    }
  }

  // MARK: - Helpers

  private func write(_ line: [String: Any]) {
    guard let log = log, var data = try? JSONSerialization.data(withJSONObject: line) else { return }
    data.append(0x0A)
    try? log.write(contentsOf: data)
  }

  private static func now() -> Int64 {
    return Int64(Date().timeIntervalSince1970 * 1000)
  }

  private static func freeBytes(_ url: URL) -> Int64? {
    return (try? url.resourceValues(forKeys: [.volumeAvailableCapacityForImportantUsageKey]))?.volumeAvailableCapacityForImportantUsage
  }
}

/// Receives the classifier's results for one run of the microphone.
private final class Listener: NSObject, SNResultsObserving {
  typealias Heard = (_ listener: Listener, _ start: Double, _ length: Double, _ sounds: [String: Double]) -> Void

  /// Time (epoch ms) of the run's first sample. Only used on the recorder's queue.
  var runStart: Double?
  private let heard: Heard

  init(heard: @escaping Heard) {
    self.heard = heard
  }

  func request(_ request: SNRequest, didProduce result: SNResult) {
    guard let result = result as? SNClassificationResult else { return }
    var sounds: [String: Double] = [:]
    // Most likely first.
    for c in result.classifications {
      if c.confidence < 0.2 { break }
      sounds[c.identifier] = c.confidence
    }
    if sounds.isEmpty { return }
    heard(self, result.timeRange.start.seconds, result.timeRange.duration.seconds, sounds)
  }
}
