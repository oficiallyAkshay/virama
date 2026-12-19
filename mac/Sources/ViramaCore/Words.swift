import Foundation

/// How words and numbers are written. Every label the app shows goes through `Words.label`.
public enum Words {
    /// The one sentence-case step: a capital first letter, and no label all in capitals.
    public static func label(_ text: String) -> String {
        var s = text.trimmingCharacters(in: .whitespacesAndNewlines)
        let letters = s.filter { $0.isLetter }
        if letters.count > 4, letters.allSatisfy({ $0.isUppercase }) { s = s.lowercased() }
        guard let first = s.first, first.isLowercase else { return s }
        return first.uppercased() + s.dropFirst()
    }

    /// "41 s", "2 min 41 s", "11 min", "2 h".
    public static func duration(_ seconds: Double, exact: Bool = false) -> String {
        let s = max(0, Int(seconds))
        if s < 60 { return "\(s) s" }
        if s < 3600 { return exact && s % 60 > 0 ? "\(s / 60) min \(s % 60) s" : "\(s / 60) min" }
        return "\(s / 3600) h"
    }

    /// "752 MB", "1.9 GB".
    public static func megabytes(_ mb: Double) -> String {
        return mb < 1000 ? "\(Int(mb.rounded())) MB" : String(format: "%.1f GB", mb / 1024)
    }

    public static func count(_ n: Int, _ one: String, _ many: String? = nil) -> String {
        return "\(n) " + (n == 1 ? one : many ?? one + "s")
    }

    /// "6:05 PM".
    public static func clock(_ date: Date, _ zone: TimeZone) -> String {
        let f = DateFormatter()
        f.locale = Locale(identifier: "en_US_POSIX")
        f.timeZone = zone
        f.dateFormat = "h:mm a"
        return f.string(from: date)
    }

    /// The engine writes ISO times with milliseconds.
    public static func date(_ value: Any?) -> Date? {
        guard let text = value as? String else { return nil }
        return withFraction.date(from: text) ?? plain.date(from: text)
    }

    // Made once: a new formatter for each log line cost seconds a refresh. ISO8601DateFormatter is thread safe.
    private static let withFraction: ISO8601DateFormatter = {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return f
    }()
    private static let plain: ISO8601DateFormatter = {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime]
        return f
    }()
}
