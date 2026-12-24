// Lightweight macOS 60 Hz mouse + keyboard telemetry logger for Screen Demo.
// Automatically suppresses keystrokes when macOS Secure Event Input (passwords/sudo) is active.
import Cocoa
import Carbon

guard CommandLine.arguments.count >= 2 else {
  fputs("Usage: mac-capture <events.jsonl>\n", stderr)
  exit(1)
}

let outputPath = CommandLine.arguments[1]
FileManager.default.createFile(atPath: outputPath, contents: nil, attributes: nil)
guard let handle = FileHandle(forWritingAtPath: outputPath) else {
  fputs("Unable to open output file: \(outputPath)\n", stderr)
  exit(1)
}

let startTime = Date().timeIntervalSinceReferenceDate
let screenFrame = NSScreen.main?.frame ?? CGRect(x: 0, y: 0, width: 1920, height: 1080)

func elapsed() -> Double {
  return Date().timeIntervalSinceReferenceDate - startTime
}

func normPoint(_ pt: CGPoint) -> (Double, Double) {
  let x = max(0.0, min(1.0, Double(pt.x / max(1.0, screenFrame.width))))
  // NSEvent.mouseLocation has origin at bottom-left; flip Y to top-left [0..1]
  let y = max(0.0, min(1.0, 1.0 - Double(pt.y / max(1.0, screenFrame.height))))
  return (x, y)
}

func writeJSON(_ dict: [String: Any]) {
  if let data = try? JSONSerialization.data(withJSONObject: dict, options: []),
     var line = String(data: data, encoding: .utf8) {
    line.append("\n")
    if let bytes = line.data(using: .utf8) {
      handle.write(bytes)
    }
  }
}

func modifierLabels(_ flags: NSEvent.ModifierFlags) -> [String] {
  var out: [String] = []
  if flags.contains(.control) { out.append("Control") }
  if flags.contains(.option) { out.append("Alt") }
  if flags.contains(.shift) { out.append("Shift") }
  if flags.contains(.command) { out.append("Meta") }
  return out
}

let timer = Timer.scheduledTimer(withTimeInterval: 1.0 / 60.0, repeats: true) { _ in
  let (x, y) = normPoint(NSEvent.mouseLocation)
  writeJSON(["t": round(elapsed() * 10000) / 10000, "type": "move", "x": x, "y": y, "cursor": "default"])
}
RunLoop.current.add(timer, forMode: .common)

NSEvent.addGlobalMonitorForEvents(matching: [.leftMouseDown, .leftMouseUp]) { ev in
  let (x, y) = normPoint(NSEvent.mouseLocation)
  let kind = ev.type == .leftMouseDown ? "down" : "up"
  writeJSON(["t": round(elapsed() * 10000) / 10000, "type": kind, "x": x, "y": y, "cursor": "default"])
}

NSEvent.addGlobalMonitorForEvents(matching: [.keyDown]) { ev in
  if IsSecureEventInputEnabled() { return }
  let mods = modifierLabels(ev.modifierFlags)
  let key = ev.charactersIgnoringModifiers ?? ""
  let special: [UInt16: String] = [36: "Enter", 48: "Tab", 53: "Escape", 51: "Backspace", 49: " "]
  let resolved = special[ev.keyCode] ?? key
  guard !resolved.isEmpty else { return }
  let (x, y) = normPoint(NSEvent.mouseLocation)
  if !mods.isEmpty || special[ev.keyCode] != nil {
    writeJSON([
      "t": round(elapsed() * 10000) / 10000,
      "type": "key",
      "key": resolved,
      "modifiers": mods,
      "x": x,
      "y": y
    ])
  } else {
    writeJSON(["t": round(elapsed() * 10000) / 10000, "type": "char", "key": resolved, "x": x, "y": y])
  }
}

signal(SIGINT) { _ in exit(0) }
signal(SIGTERM) { _ in exit(0) }

RunLoop.current.run()
