// swift-tools-version: 5.9
import PackageDescription

let package = Package(
    name: "align-confirm-helper",
    platforms: [.macOS(.v13)],
    products: [.executable(name: "align-confirm-helper", targets: ["AlignConfirmHelper"])],
    targets: [.executableTarget(name: "AlignConfirmHelper")]
)
