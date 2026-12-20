import AppKit
import SwiftUI
import ViramaCore
import ViramaViews

final class AppDelegate: NSObject, NSApplicationDelegate {
    func applicationWillFinishLaunching(_ notification: Notification) {
        // A menu bar app: no Dock icon, no app menu.
        NSApp.setActivationPolicy(.accessory)
    }
}

struct ViramaApp: App {
    @NSApplicationDelegateAdaptor(AppDelegate.self) private var delegate
    @StateObject private var model: AppModel

    init() {
        let model = AppModel()
        _model = StateObject(wrappedValue: model)
        model.start()
    }

    var body: some Scene {
        MenuBarExtra {
            MenuContent(model: model, spotlight: model.spotlight)
        } label: {
            // The menu bar draws images and text only, so the label is rendered to an image.
            Image(nsImage: model.iconImage)
                .accessibilityLabel(model.icon.spoken)
        }
        .menuBarExtraStyle(.window)
    }
}

struct MenuContent: View {
    @ObservedObject var model: AppModel
    @ObservedObject var spotlight: SpotlightController

    var body: some View {
        HStack(alignment: .top, spacing: 16) {
            VStack(alignment: .leading, spacing: 10) {
                if let warning = spotlight.status.warning {
                    SpotlightWarning(text: warning, addInSettings: { spotlight.act(.manual) }, useHelper: { spotlight.act(.useHelper) })
                }
                PanelView(tab: model.tab, load: model.loadPanel, disk: model.diskPanel, failure: model.failure,
                      onTab: { model.tab = $0 }, onLoad: { model.perform($0) }, onDisk: { model.perform($0) },
                      onUpdate: { model.update() }, onRetry: { model.retry() },
                      onSettings: { withAnimation(Motion.move) { model.showSettings.toggle() } })
            }
            if model.showSettings {
                SettingsView(settings: model.settings, startAtLogin: model.startAtLogin, spotlight: spotlight.status, canQuit: true) { model.change($0) }
                    .transition(Motion.appear)
            }
        }
        .padding(12)
        .onAppear { model.refresh() }
    }
}
