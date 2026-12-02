// swift-tools-version: 5.9
import PackageDescription

let package = Package(
    name: "GroupIcon",
    platforms: [
        .macOS(.v13)
    ],
    products: [
        .library(name: "GroupIconCore", targets: ["GroupIconCore"]),
        .executable(name: "GroupIcon", targets: ["GroupIcon"])
    ],
    targets: [
        .target(
            name: "GroupIconCore"
        ),
        .executableTarget(
            name: "GroupIcon",
            dependencies: ["GroupIconCore"]
        ),
        .testTarget(
            name: "GroupIconCoreTests",
            dependencies: ["GroupIconCore"]
        )
    ]
)
