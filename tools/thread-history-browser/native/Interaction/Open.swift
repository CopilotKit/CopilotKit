import XCTest
final class Open: XCTestCase {
  func testOpenLocalExpoProject() throws {
    let expo = XCUIApplication(bundleIdentifier:"host.exp.Exponent")
    if expo.state != .notRunning { expo.terminate() }
    let springboard = XCUIApplication(bundleIdentifier:"com.apple.springboard")
    XCUIDevice.shared.system.open(URL(string:"exp://127.0.0.1:15195")!)
    let open = springboard.buttons["Open"]
    if open.waitForExistence(timeout:3) { open.tap() }
    XCTAssertTrue(expo.wait(for: .runningForeground, timeout: 12))
    let menu = expo.buttons["Continue"]
    if menu.waitForExistence(timeout: 5) { menu.tap() }
    let dismiss = expo.buttons.matching(NSPredicate(format: "label CONTAINS[c] 'close'")).firstMatch
    if dismiss.waitForExistence(timeout: 2) { dismiss.tap() }
    let verified = expo.staticTexts["Earlier page, live update and thread switch verified"]
    XCTAssertTrue(verified.waitForExistence(timeout: 20))
    let image = XCTAttachment(screenshot: expo.screenshot())
    image.name = "Verified native thread"
    image.lifetime = .keepAlways
    add(image)
  }
}
