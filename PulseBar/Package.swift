// swift-tools-version: 5.9
import PackageDescription

let package = Package(
    name: "PulseBar",
    platforms: [
        .macOS(.v13)
    ],
    products: [
        .library(name: "PulseBarCore", targets: ["PulseBarCore"]),
        .executable(name: "PulseBar", targets: ["PulseBar"])
    ],
    targets: [
        .target(
            name: "PulseBarCore"
        ),
        .executableTarget(
            name: "PulseBar",
            dependencies: ["PulseBarCore"]
        ),
        .testTarget(
            name: "PulseBarCoreTests",
            dependencies: ["PulseBarCore"]
        )
    ]
)
