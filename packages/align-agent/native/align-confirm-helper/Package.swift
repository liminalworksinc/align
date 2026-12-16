// swift-tools-version: 5.9
import Foundation
import PackageDescription

let packageDir = URL(fileURLWithPath: #filePath).deletingLastPathComponent().path
let infoPlistPath = URL(fileURLWithPath: packageDir).appendingPathComponent("Info.plist").path

let package = Package(
    name: "align-confirm-helper",
    platforms: [.macOS(.v13)],
    products: [.executable(name: "align-confirm-helper", targets: ["AlignConfirmHelper"])],
    targets: [
        .executableTarget(
            name: "AlignConfirmHelper",
            linkerSettings: [
                .unsafeFlags(
                    ["-Xlinker", "-sectcreate", "-Xlinker", "__TEXT", "-Xlinker", "__info_plist", "-Xlinker", infoPlistPath],
                    .when(platforms: [.macOS])
                ),
            ]
        ),
    ]
)
