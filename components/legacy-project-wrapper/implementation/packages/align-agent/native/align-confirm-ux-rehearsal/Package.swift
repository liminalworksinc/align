// swift-tools-version: 5.9
import PackageDescription

let package = Package(
    name: "align-confirm-ux-rehearsal",
    platforms: [.macOS(.v13)],
    products: [.library(name: "AlignConfirmUXRehearsal", targets: ["AlignConfirmUXRehearsal"])],
    targets: [
        .target(name: "AlignConfirmUXRehearsal"),
        .testTarget(name: "ConfirmUXTests", dependencies: ["AlignConfirmUXRehearsal"]),
    ]
)
