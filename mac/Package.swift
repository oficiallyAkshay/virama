// swift-tools-version:5.9
import PackageDescription

let package = Package(
    name: "Virama",
    platforms: [.macOS(.v14)],
    products: [
        .executable(name: "Virama", targets: ["Virama"]),
        .executable(name: "virama-pictures", targets: ["virama-pictures"]),
    ],
    targets: [
        // Trash Panda's records and rules, copied from its repository (MIT). Its files drive the Disk tab.
        .target(name: "TrashPandaCore"),
        // Logic only: Foundation, no AppKit, no SwiftUI.
        .target(name: "ViramaCore", dependencies: ["TrashPandaCore"]),
        // SwiftUI pieces. Pictures are injected, nothing is loaded here.
        .target(name: "ViramaViews", dependencies: ["ViramaCore", "TrashPandaCore"]),
        // The menu bar app: draws and wires.
        .executableTarget(name: "Virama", dependencies: ["ViramaCore", "ViramaViews", "TrashPandaCore"]),
        // Renders every setup page and panel state to PNG.
        .executableTarget(name: "virama-pictures", dependencies: ["ViramaCore", "ViramaViews", "TrashPandaCore"]),
        .testTarget(name: "ViramaCoreTests", dependencies: ["ViramaCore", "TrashPandaCore"]),
    ]
)
