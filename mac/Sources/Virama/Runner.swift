import Foundation

/// Runs a command with `Process`. Never a shell.
enum Runner {
    static func run(_ argv: [String], environment: [String: String] = [:]) async -> (status: Int32, output: String, error: String) {
        return await withCheckedContinuation { continuation in
            DispatchQueue.global(qos: .userInitiated).async {
                let process = Process()
                process.executableURL = URL(fileURLWithPath: argv[0])
                process.arguments = Array(argv.dropFirst())
                var env = ProcessInfo.processInfo.environment
                env["NO_UPDATE_NOTIFIER"] = "1"
                env.merge(environment) { _, new in new }
                process.environment = env
                let out = Pipe(), err = Pipe()
                process.standardOutput = out
                process.standardError = err
                process.standardInput = FileHandle.nullDevice
                do {
                    try process.run()
                } catch {
                    continuation.resume(returning: (-1, "", error.localizedDescription))
                    return
                }
                let data = out.fileHandleForReading.readDataToEndOfFile()
                let errors = err.fileHandleForReading.readDataToEndOfFile()
                process.waitUntilExit()
                continuation.resume(returning: (process.terminationStatus, String(decoding: data, as: UTF8.self),
                                                String(decoding: errors, as: UTF8.self)))
            }
        }
    }
}
