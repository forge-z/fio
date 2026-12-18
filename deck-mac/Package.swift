// swift-tools-version: 6.0
import PackageDescription

let package = Package(
    name: "FioDeck",
    platforms: [.macOS(.v14)],
    products: [.executable(name: "FioDeck", targets: ["FioDeck"])],
    targets: [
        .target(name: "DeckCore"),
        .executableTarget(name: "FioDeck", dependencies: ["DeckCore"]),
        .testTarget(name: "DeckCoreTests", dependencies: ["DeckCore"]),
    ]
)
