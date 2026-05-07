// appify native shell — hosts a localhost dev server in a WKWebView so the
// .app bundle owns its window (and therefore its Dock icon, activation, and
// single-instance semantics).
//
// Usage: wrapper <url> [app-name] [port] [pid-file] [polyfill-js-path] [project-root]
//   url               — http(s) URL to load (typically http://localhost:PORT)
//   app-name          — window title and Dock badge (e.g. "Momó Studio")
//   port              — optional, used by Cmd+Q to sweep stragglers off the dev port
//   pid-file          — optional, path to the daemonized server's pid file.
//                       killServer() ALSO looks for `backend.pid` and
//                       `backend.port` as siblings in the same directory and
//                       cleans them up too — that's how A3.2 multi-server
//                       Cmd+Q tears down the backend without extra argv.
//                       Single-server projects don't have those files; the
//                       sibling pass is a no-op for them.
//   polyfill-js-path  — optional, absolute path to a JS file injected at
//                       document_start. Used to polyfill browser APIs that
//                       WebKit doesn't implement (e.g. File System Access).
//                       The polyfill is the agent's responsibility — see the
//                       skill's `fsa-polyfill-template.js` for a worked
//                       example. Pass an empty string to skip injection.
//   project-root      — optional, absolute project path. Repo Hunter uses this
//                       to find state/in-progress.<backend>.json on Cmd+Q.
//
// Build: swiftc -O wrapper.swift -o <out> -framework Cocoa -framework WebKit
//
// WHY THIS EXISTS (read before "improving"):
// Earlier appify revisions used Chrome `--app=URL`. That fails three structural
// requirements at once: (1) the Dock icon shows Chrome's icon while a window is
// open (Chrome owns the window's process tree, not us), (2) clicking the Dock
// icon while running opens a duplicate window because LaunchServices doesn't
// recognize the Chrome process as belonging to our .app, (3) Chrome's profile
// init costs multiple seconds per launch. A native NSWindow + WKWebView fixes
// all three by structure: the .app's identity is the foreground process, so
// macOS keeps showing OUR icon, NSApplication handles single-instance
// activation natively, and WebKit boots in ~200ms.

import Cocoa
import WebKit

private let DEFAULT_WIDTH: CGFloat = 1280
private let DEFAULT_HEIGHT: CGFloat = 820

final class AppDelegate: NSObject,
    NSApplicationDelegate,
    NSWindowDelegate,
    WKNavigationDelegate,
    WKUIDelegate
{
    private let url: URL
    private let appName: String
    private let port: Int?
    private let pidFilePath: String?
    private let polyfillJSPath: String?
    private let projectRootPath: String?
    private var window: NSWindow!
    private var webView: WKWebView!
    private var quittingViaWindowClose = false
    private var stopAndQuitInProgress = false

    init(
        url: URL,
        appName: String,
        port: Int?,
        pidFilePath: String?,
        polyfillJSPath: String?,
        projectRootPath: String?
    ) {
        self.url = url
        self.appName = appName
        self.port = port
        self.pidFilePath = pidFilePath
        self.polyfillJSPath = polyfillJSPath
        self.projectRootPath = projectRootPath
        super.init()
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        // Build the standard macOS menu bar. Without this, the NSApp responder
        // chain has no Edit-menu items, so Cmd+C/V/X/A and Cmd+Z don't route
        // to cut:/copy:/paste:/selectAll:/undo:/redo: on the first responder
        // (the WKWebView). Stock macOS apps get this for free via their nib;
        // a programmatic Cocoa app has to wire it up itself.
        setupMenu()

        let frame = NSRect(x: 0, y: 0, width: DEFAULT_WIDTH, height: DEFAULT_HEIGHT)

        window = NSWindow(
            contentRect: frame,
            styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView],
            backing: .buffered,
            defer: false
        )
        window.title = appName
        window.setFrameAutosaveName("AppifyWindow.\(appName)")
        window.tabbingMode = .disallowed
        window.delegate = self
        window.center()

        let config = WKWebViewConfiguration()
        config.websiteDataStore = .default()

        // AUTOPLAY: public API. On macOS this defaults to [] already, but be
        // explicit. The PRIVATE WKPreferences SPI keys
        // (`requiresUserGestureFor{Media,Video,Audio}Playback`) THROW
        // NSUnknownKeyException on current SDKs and the crash happens in
        // applicationDidFinishLaunching before the window is even constructed —
        // silent black window. DO NOT TOUCH THEM. Real fix is below in
        // synthesizeGesture(): post a synthetic NSEvent click after the first
        // didFinish to give WebKit the platform user-activation it wants.
        config.mediaTypesRequiringUserActionForPlayback = []
        config.allowsAirPlayForMediaPlayback = true
        // Right-click → Inspect Element.
        config.preferences.setValue(true, forKey: "developerExtrasEnabled")

        // Optional polyfill injection. The agent ships a per-project JS file
        // (e.g. an FSA shim for apps that call showDirectoryPicker) and passes
        // its absolute path via argv. We load and inject at document_start.
        if let path = polyfillJSPath,
           !path.isEmpty,
           let polyfill = try? String(contentsOfFile: path, encoding: .utf8)
        {
            let userScript = WKUserScript(
                source: polyfill,
                injectionTime: .atDocumentStart,
                forMainFrameOnly: true
            )
            config.userContentController.addUserScript(userScript)
        }

        webView = WKWebView(frame: frame, configuration: config)
        webView.navigationDelegate = self
        webView.uiDelegate = self
        webView.autoresizingMask = [.width, .height]
        window.contentView = webView

        webView.load(URLRequest(url: url))
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
    }

    private func setupMenu() {
        let mainMenu = NSMenu()

        // ── App menu (first slot, named after the app) ──
        let appItem = NSMenuItem()
        let appMenu = NSMenu()
        appMenu.addItem(
            withTitle: "About \(appName)",
            action: #selector(NSApplication.orderFrontStandardAboutPanel(_:)),
            keyEquivalent: ""
        )
        appMenu.addItem(.separator())
        appMenu.addItem(
            withTitle: "Hide \(appName)",
            action: #selector(NSApplication.hide(_:)),
            keyEquivalent: "h"
        )
        let hideOthers = NSMenuItem(
            title: "Hide Others",
            action: #selector(NSApplication.hideOtherApplications(_:)),
            keyEquivalent: "h"
        )
        hideOthers.keyEquivalentModifierMask = [.command, .option]
        appMenu.addItem(hideOthers)
        appMenu.addItem(
            withTitle: "Show All",
            action: #selector(NSApplication.unhideAllApplications(_:)),
            keyEquivalent: ""
        )
        appMenu.addItem(.separator())
        appMenu.addItem(
            withTitle: "Quit \(appName)",
            action: #selector(NSApplication.terminate(_:)),
            keyEquivalent: "q"
        )
        appItem.submenu = appMenu
        mainMenu.addItem(appItem)

        // ── Edit menu (Cmd+C/V/X/A, Cmd+Z, Cmd+Shift+Z) ──
        let editItem = NSMenuItem()
        let editMenu = NSMenu(title: "Edit")
        editMenu.addItem(
            withTitle: "Undo",
            action: Selector(("undo:")),
            keyEquivalent: "z"
        )
        let redo = NSMenuItem(
            title: "Redo",
            action: Selector(("redo:")),
            keyEquivalent: "z"
        )
        redo.keyEquivalentModifierMask = [.command, .shift]
        editMenu.addItem(redo)
        editMenu.addItem(.separator())
        editMenu.addItem(
            withTitle: "Cut",
            action: #selector(NSText.cut(_:)),
            keyEquivalent: "x"
        )
        editMenu.addItem(
            withTitle: "Copy",
            action: #selector(NSText.copy(_:)),
            keyEquivalent: "c"
        )
        editMenu.addItem(
            withTitle: "Paste",
            action: #selector(NSText.paste(_:)),
            keyEquivalent: "v"
        )
        editMenu.addItem(
            withTitle: "Select All",
            action: #selector(NSText.selectAll(_:)),
            keyEquivalent: "a"
        )
        editItem.submenu = editMenu
        mainMenu.addItem(editItem)

        // ── View menu (Reload — useful for poking at the running app) ──
        let viewItem = NSMenuItem()
        let viewMenu = NSMenu(title: "View")
        let reload = NSMenuItem(
            title: "Reload",
            action: #selector(reloadWebView(_:)),
            keyEquivalent: "r"
        )
        reload.target = self
        viewMenu.addItem(reload)
        viewItem.submenu = viewMenu
        mainMenu.addItem(viewItem)

        // ── Window menu (Minimize, Zoom — standard macOS) ──
        let windowItem = NSMenuItem()
        let windowMenu = NSMenu(title: "Window")
        windowMenu.addItem(
            withTitle: "Minimize",
            action: #selector(NSWindow.performMiniaturize(_:)),
            keyEquivalent: "m"
        )
        windowMenu.addItem(
            withTitle: "Zoom",
            action: #selector(NSWindow.performZoom(_:)),
            keyEquivalent: ""
        )
        windowItem.submenu = windowMenu
        mainMenu.addItem(windowItem)
        NSApp.windowsMenu = windowMenu

        NSApp.mainMenu = mainMenu
    }

    @objc private func reloadWebView(_ sender: Any?) {
        webView?.reload()
    }

    private var hasSynthesizedGesture = false

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        // WebKit treats the first user click as the platform user-activation
        // that unlocks programmatic media playback. Posting a synthetic
        // NSEvent mouseDown/mouseUp pair counts as a real gesture (unlike
        // dispatchEvent's synthetic events from JS, which don't). Do this
        // exactly once, at a coordinate inside the dark titlebar/header strip
        // where there is no clickable HTML, so the click can't trigger any UI.
        if !hasSynthesizedGesture {
            hasSynthesizedGesture = true
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.05) { [weak self] in
                self?.synthesizeGesture()
            }
        }
    }

    private func synthesizeGesture() {
        guard let window = window else { return }
        let location = NSPoint(x: 5, y: 5)  // top-left, inside the WKWebView frame
        guard
            let down = NSEvent.mouseEvent(
                with: .leftMouseDown,
                location: location,
                modifierFlags: [],
                timestamp: ProcessInfo.processInfo.systemUptime,
                windowNumber: window.windowNumber,
                context: nil,
                eventNumber: 0,
                clickCount: 1,
                pressure: 1.0
            ),
            let up = NSEvent.mouseEvent(
                with: .leftMouseUp,
                location: location,
                modifierFlags: [],
                timestamp: ProcessInfo.processInfo.systemUptime,
                windowNumber: window.windowNumber,
                context: nil,
                eventNumber: 0,
                clickCount: 1,
                pressure: 0.0
            )
        else { return }
        webView.mouseDown(with: down)
        webView.mouseUp(with: up)
        // The page may have already called play() before the gesture
        // arrived — kick it again now that we have user activation.
        webView.evaluateJavaScript(
            """
            (function () {
              var v = document.querySelector('video');
              if (v) { try { v.play().catch(function(){}); } catch(_) {} }
            })()
            """
        )
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
        true
    }

    func windowShouldClose(_ sender: NSWindow) -> Bool {
        // Distinguish red-X close from Cmd+Q. Red-X = leave server warm
        // (daemon-mode); Cmd+Q = full shutdown including the dev server.
        quittingViaWindowClose = true
        return true
    }

    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        if stopAndQuitInProgress {
            return .terminateNow
        }

        // If any hunts are in progress, ask the user what to do. The viewer
        // server writes one marker per backend (state/in-progress.<backend>.json)
        // while that backend's hunt is running. With Claude + Codex able to
        // run side-by-side, there can be 1 or 2 markers; enumerate all of
        // them so the dialog tells the user exactly what's at stake.
        let hunts = readInProgressMarkers()
        if !hunts.isEmpty {
            return showQuitWhileRunningDialog(hunts: hunts)
        }
        if !quittingViaWindowClose {
            killServer()
        }
        return .terminateNow
    }

    private struct InProgressHunt {
        let backend: String
        let info: [String: Any]
    }

    private func readInProgressMarkers() -> [InProgressHunt] {
        // The viewer writes <project>/state/in-progress.<backend>.json.
        // We don't have the project root in argv — pidFilePath is
        // ~/Library/Logs/<App>/server.pid — so the run script exports
        // APPIFY_PROJECT_ROOT for us to read. Without it the dialog
        // silently won't fire (which fails closed: the user just gets
        // a normal quit instead of a dialog they expected).
        guard let stateDir = projectStateDir() else { return [] }
        let backends = ["claude", "codex"]
        var out: [InProgressHunt] = []
        for backend in backends {
            let p = (stateDir as NSString).appendingPathComponent("in-progress.\(backend).json")
            guard FileManager.default.fileExists(atPath: p),
                  let data = try? Data(contentsOf: URL(fileURLWithPath: p)),
                  let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
            else { continue }

            if let serverSaysActive = serverReportsBackendActive(backend) {
                if serverSaysActive {
                    out.append(InProgressHunt(backend: backend, info: obj))
                } else {
                    // Stale marker: the viewer is alive and authoritative, and
                    // it says this backend has no active run. Remove the marker
                    // so Cmd+Q does not keep nagging on a completed hunt.
                    try? FileManager.default.removeItem(atPath: p)
                }
                continue
            }

            // If the viewer cannot answer, fall back to the recorded process.
            // This preserves the safety dialog during a wedged server, while
            // still clearing markers whose orchestrator process is gone.
            if markerPidIsAlive(obj) {
                out.append(InProgressHunt(backend: backend, info: obj))
            } else {
                try? FileManager.default.removeItem(atPath: p)
            }
        }
        return out
    }

    private func serverReportsBackendActive(_ backend: String) -> Bool? {
        let scheme = url.scheme ?? "http"
        let host = url.host ?? "localhost"
        let portPart = url.port.map { ":\($0)" } ?? ""
        let endpoint = "\(scheme)://\(host)\(portPart)/api/runs/current"

        let task = Process()
        task.executableURL = URL(fileURLWithPath: "/usr/bin/curl")
        task.arguments = ["-fsS", "-m", "1", endpoint]

        let out = Pipe()
        task.standardOutput = out
        task.standardError = Pipe()

        do {
            try task.run()
            task.waitUntilExit()
        } catch {
            return nil
        }
        guard task.terminationStatus == 0 else { return nil }

        let data = out.fileHandleForReading.readDataToEndOfFile()
        guard
            let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
            let runs = obj["runs"] as? [String: Any],
            let value = runs[backend]
        else { return nil }

        return !(value is NSNull)
    }

    private func markerPidIsAlive(_ info: [String: Any]) -> Bool {
        let rawPid = info["pid"]
        let pid: Int32?
        if let n = rawPid as? NSNumber {
            pid = n.int32Value
        } else if let i = rawPid as? Int {
            pid = Int32(i)
        } else {
            pid = nil
        }
        guard let pid = pid, pid > 1 else { return false }
        return kill(pid, 0) == 0
    }

    private func deriveProjectRootFromPidPath(_ pidPath: String) -> String {
        // pidPath is something like ~/Library/Logs/<App>/server.pid — that's
        // not the project root. Without an env var or argv we can't reliably
        // recover it; return empty string and accept that the dialog won't
        // fire. (The run script in run-template.sh DOES export
        // APPIFY_PROJECT_ROOT, so the env path is the normal route.)
        return ""
    }

    private func showQuitWhileRunningDialog(
        hunts: [InProgressHunt]
    ) -> NSApplication.TerminateReply {
        let alert = NSAlert()
        alert.alertStyle = .warning

        if hunts.count == 1 {
            let h = hunts[0]
            let cfg = h.info["config"] as? [String: Any]
            let topic = (cfg?["topic"] as? String) ?? "current run"
            let depth = (cfg?["depth"] as? String) ?? ""
            alert.messageText = "A \(h.backend) hunt is in progress."
            alert.informativeText =
                "Topic: \(topic)\(depth.isEmpty ? "" : " · \(depth)")\n\n"
                + "If you stop and quit, partial results may be lost. "
                + "You can also leave it running in the background — the window "
                + "closes but the hunt keeps going. Open the app later to see results."
            alert.addButton(withTitle: "Continue in background")  // .alertFirstButtonReturn
            alert.addButton(withTitle: "Stop hunt and quit")      // .alertSecondButtonReturn
            alert.addButton(withTitle: "Cancel")                  // .alertThirdButtonReturn
        } else {
            let lines: String = hunts.map { h -> String in
                let cfg = h.info["config"] as? [String: Any]
                let topic = (cfg?["topic"] as? String) ?? "?"
                let depth = (cfg?["depth"] as? String) ?? ""
                return "  • \(h.backend) — \(topic)\(depth.isEmpty ? "" : " · \(depth)")"
            }.joined(separator: "\n")
            alert.messageText = "\(hunts.count) hunts are in progress."
            alert.informativeText =
                "\(lines)\n\n"
                + "If you stop and quit, partial results may be lost for all of "
                + "them. You can also leave them running in the background — the "
                + "window closes but the hunts keep going. Open the app later "
                + "to see results."
            alert.addButton(withTitle: "Continue in background")  // .alertFirstButtonReturn
            alert.addButton(withTitle: "Stop all and quit")       // .alertSecondButtonReturn
            alert.addButton(withTitle: "Cancel")                  // .alertThirdButtonReturn
        }

        let response = alert.runModal()
        switch response {
        case .alertFirstButtonReturn:
            // Background: hide window, leave server + child(ren) alive.
            window?.orderOut(nil)
            return .terminateCancel
        case .alertSecondButtonReturn:
            stopHuntsAndQuit(hunts: hunts)
            return .terminateNow
        default:
            // Cancel: do nothing.
            return .terminateCancel
        }
    }

    private func stopHuntsAndQuit(hunts: [InProgressHunt]) {
        // Stop through the viewer first so it can persist logs and clear the
        // marker it wrote. The direct server kill below remains the hard
        // fallback for a wedged viewer.
        stopAndQuitInProgress = true
        for hunt in hunts {
            requestCancelViaServer(backend: hunt.backend)
        }
        waitForMarkersToClear(backends: hunts.map { $0.backend }, timeoutSeconds: 5.0)

        // If the server was too wedged to clear its marker, make the quit
        // decision final: stop the recorded orchestrator pid and remove the
        // stale marker before tearing down the viewer.
        for hunt in hunts {
            terminateMarkedPid(hunt)
            removeMarkerFile(backend: hunt.backend)
        }
        killServer()
    }

    private func requestCancelViaServer(backend: String) {
        let scheme = url.scheme ?? "http"
        let host = url.host ?? "localhost"
        let portPart = url.port.map { ":\($0)" } ?? ""
        guard let encodedBackend = backend.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) else {
            return
        }
        let endpoint = "\(scheme)://\(host)\(portPart)/api/runs/current?backend=\(encodedBackend)"

        let task = Process()
        task.executableURL = URL(fileURLWithPath: "/usr/bin/curl")
        task.arguments = ["-fsS", "-m", "2", "-X", "DELETE", endpoint]
        task.standardOutput = Pipe()
        task.standardError = Pipe()
        try? task.run()
        task.waitUntilExit()
    }

    private func waitForMarkersToClear(backends: [String], timeoutSeconds: TimeInterval) {
        let deadline = Date().addingTimeInterval(timeoutSeconds)
        while Date() < deadline {
            let anyStillPresent = backends.contains { backend in
                guard let p = markerPath(backend: backend) else { return false }
                return FileManager.default.fileExists(atPath: p)
            }
            if !anyStillPresent { return }
            Thread.sleep(forTimeInterval: 0.1)
        }
    }

    private func terminateMarkedPid(_ hunt: InProgressHunt) {
        let rawPid = hunt.info["pid"]
        let pid: Int32?
        if let n = rawPid as? NSNumber {
            pid = n.int32Value
        } else if let i = rawPid as? Int {
            pid = Int32(i)
        } else {
            pid = nil
        }
        guard let pid = pid, pid > 1 else { return }
        kill(pid, SIGTERM)
    }

    private func removeMarkerFile(backend: String) {
        guard let p = markerPath(backend: backend) else { return }
        try? FileManager.default.removeItem(atPath: p)
    }

    private func markerPath(backend: String) -> String? {
        guard let stateDir = projectStateDir() else { return nil }
        return (stateDir as NSString).appendingPathComponent("in-progress.\(backend).json")
    }

    private func projectStateDir() -> String? {
        let envRoot = ProcessInfo.processInfo.environment["APPIFY_PROJECT_ROOT"]
        let projectRoot: String
        if let projectRootPath = projectRootPath, !projectRootPath.isEmpty {
            projectRoot = projectRootPath
        } else if let envRoot = envRoot, !envRoot.isEmpty {
            projectRoot = envRoot
        } else if let bundledRoot = projectRootFromBundledRunScript() {
            projectRoot = bundledRoot
        } else if let pidPath = pidFilePath {
            projectRoot = deriveProjectRootFromPidPath(pidPath)
        } else {
            projectRoot = ""
        }
        if projectRoot.isEmpty { return nil }
        return (projectRoot as NSString).appendingPathComponent("state")
    }

    private func projectRootFromBundledRunScript() -> String? {
        let runPath = (Bundle.main.bundlePath as NSString)
            .appendingPathComponent("Contents/MacOS/run")
        guard let raw = try? String(contentsOfFile: runPath, encoding: .utf8) else {
            return nil
        }
        for line in raw.split(separator: "\n", omittingEmptySubsequences: false) {
            guard line.hasPrefix("PROJECT_ROOT=") else { continue }
            var value = String(line.dropFirst("PROJECT_ROOT=".count))
                .trimmingCharacters(in: .whitespacesAndNewlines)
            if value.hasPrefix("\"") && value.hasSuffix("\"") && value.count >= 2 {
                value.removeFirst()
                value.removeLast()
            } else if value.hasPrefix("'") && value.hasSuffix("'") && value.count >= 2 {
                value.removeFirst()
                value.removeLast()
            }
            return value.isEmpty ? nil : value
        }
        return nil
    }

    func applicationShouldHandleReopen(
        _ sender: NSApplication,
        hasVisibleWindows flag: Bool
    ) -> Bool {
        if !flag, let window = window {
            window.makeKeyAndOrderFront(nil)
        }
        return true
    }

    func webView(
        _ webView: WKWebView,
        decidePolicyFor navigationAction: WKNavigationAction,
        decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
    ) {
        guard let target = navigationAction.request.url else {
            decisionHandler(.allow)
            return
        }
        // External links open in the user's default browser, not in the .app
        // window. Anything localhost stays in-window.
        if let host = target.host,
            host != "localhost",
            host != "127.0.0.1",
            !host.hasSuffix(".localhost")
        {
            NSWorkspace.shared.open(target)
            decisionHandler(.cancel)
            return
        }
        decisionHandler(.allow)
    }

    func webView(
        _ webView: WKWebView,
        runJavaScriptAlertPanelWithMessage message: String,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping () -> Void
    ) {
        let alert = NSAlert()
        alert.messageText = appName
        alert.informativeText = message
        alert.runModal()
        completionHandler()
    }

    // Without this, WKWebView silently resolves window.confirm() to false —
    // any "are you sure?" flow in the page (delete run, stop hunt, reset
    // prompt) reads as a no-op to the user because the dialog never shows.
    func webView(
        _ webView: WKWebView,
        runJavaScriptConfirmPanelWithMessage message: String,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping (Bool) -> Void
    ) {
        let alert = NSAlert()
        alert.messageText = appName
        alert.informativeText = message
        alert.addButton(withTitle: "OK")      // .alertFirstButtonReturn → true
        alert.addButton(withTitle: "Cancel")  // .alertSecondButtonReturn → false
        completionHandler(alert.runModal() == .alertFirstButtonReturn)
    }

    private func killServer() {
        // Frontend (or single-server) — recorded PID + argv port.
        terminatePid(fromFile: pidFilePath, removeFile: true)
        if let p = port {
            sweepPort(p)
        }

        // Multi-server sibling discovery. The multiserver run-template only
        // passes `server.pid` and the FE port to wrapper, so without this
        // pass the backend leaks past Cmd+Q. Look in the same directory as
        // pidFilePath for `backend.pid` / `backend.port` and clean them up.
        // Backward-compatible: single-server projects won't have these files.
        guard let pidPath = pidFilePath else { return }
        let logDir = (pidPath as NSString).deletingLastPathComponent
        let backendPidPath = (logDir as NSString).appendingPathComponent("backend.pid")
        let backendPortPath = (logDir as NSString).appendingPathComponent("backend.port")
        terminatePid(fromFile: backendPidPath, removeFile: true)
        if let raw = try? String(contentsOfFile: backendPortPath, encoding: .utf8),
            let bport = Int(raw.trimmingCharacters(in: .whitespacesAndNewlines)),
            bport > 0
        {
            sweepPort(bport)
            // Don't remove backend.port — symmetric with how the existing
            // FE branch leaves server.port intact. desktop-quit.sh and the
            // launcher's stale-state cleanup handle port-file lifecycle.
        }
    }

    private func terminatePid(fromFile path: String?, removeFile: Bool) {
        guard let path = path,
            let raw = try? String(contentsOfFile: path, encoding: .utf8),
            let pid = Int32(raw.trimmingCharacters(in: .whitespacesAndNewlines)),
            pid > 1
        else { return }
        kill(pid, SIGTERM)
        if removeFile {
            try? FileManager.default.removeItem(atPath: path)
        }
    }

    private func sweepPort(_ p: Int) {
        let task = Process()
        task.executableURL = URL(fileURLWithPath: "/bin/sh")
        task.arguments = [
            "-c",
            "for q in $(/usr/sbin/lsof -ti tcp:\(p) 2>/dev/null); do /bin/kill -TERM $q 2>/dev/null; done",
        ]
        try? task.run()
        task.waitUntilExit()
    }
}

let arguments = CommandLine.arguments
guard arguments.count >= 2, let url = URL(string: arguments[1]) else {
    FileHandle.standardError.write(
        Data("usage: wrapper <url> [app-name] [port] [pid-file] [polyfill-js-path] [project-root]\n".utf8))
    exit(2)
}
let appName = arguments.count >= 3 ? arguments[2] : "App"
let port = arguments.count >= 4 ? Int(arguments[3]) : nil
let pidFilePath = arguments.count >= 5 && !arguments[4].isEmpty ? arguments[4] : nil
let polyfillJSPath = arguments.count >= 6 && !arguments[5].isEmpty ? arguments[5] : nil
let projectRootPath = arguments.count >= 7 && !arguments[6].isEmpty ? arguments[6] : nil

let app = NSApplication.shared
let delegate = AppDelegate(
    url: url,
    appName: appName,
    port: port,
    pidFilePath: pidFilePath,
    polyfillJSPath: polyfillJSPath,
    projectRootPath: projectRootPath
)
app.delegate = delegate
app.setActivationPolicy(.regular)
app.run()
