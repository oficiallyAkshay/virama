import Foundation

// `Virama --spotlight-off`, run by `virama spotlight-off`: removes the folders the Spotlight helper added, then the
// helper, and exits. Without it, the menu bar app.
if CommandLine.arguments.contains("--spotlight-off") {
    Task {
        if let said = await SpotlightClient.turnOff() {
            FileHandle.standardError.write(Data("\(said)\n".utf8))
            exit(1)
        }
        print("The Spotlight helper and the exclusions it added are removed.")
        exit(0)
    }
    dispatchMain()
}
ViramaApp.main()
