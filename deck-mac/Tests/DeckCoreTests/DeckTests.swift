import Foundation
import Testing
@testable import DeckCore

@Test func pairingUsesRelayPathAndSplitsCode() throws {
    let pairing = try Pairing(url: "wss://example.com:444/", code: "fio.ABCDEFabcdef0123\n", label: " Mac ")
    #expect(pairing.url.absoluteString == "wss://example.com:444/v1/deck")
    #expect(pairing.serverId == "fio")
    #expect(pairing.code == "ABCDEFabcdef0123")
    #expect(pairing.label == "Mac")
    for url in ["ws://example.com", "wss://user@example.com", "wss://example.com/chat", "wss://example.com?q=x"] {
        #expect(throws: DeckError.invalidURL) {
            try Pairing(url: url, code: "fio.ABCDEFabcdef0123", label: "Mac")
        }
    }
    #expect(throws: DeckError.invalidCode) {
        try Pairing(url: "wss://example.com", code: "fio.short", label: "Mac")
    }
}

@Test func rpcUsesTextJSONAndExplicitNull() throws {
    let text = try Wire.request(id: "request-1", method: "approval.respond", params: [
        "token": "fixture", "optionId": NSNull(), "approvalId": Int64(71),
    ])
    let data = Data(text.utf8)
    let frame = try JSONDecoder().decode(Wire.Frame.self, from: data)
    #expect(frame.jsonrpc == "2.0")
    #expect(frame.id == "request-1")
    #expect(frame.method == "approval.respond")
    let params = try #require(try JSONSerialization.jsonObject(with: Wire.payload(data, key: "params")) as? [String: Any])
    #expect(params["optionId"] is NSNull)
    #expect(params["token"] as? String == "fixture")
    #expect(throws: DeckError.frameTooLarge) {
        try Wire.request(id: "id", method: "messages.send", params: ["text": String(repeating: "\u{1}", count: 8192)])
    }
}

private let queued = """
    {"seq":42,"chatId":"deck:chat","role":"user","text":"Hello","createdAt":1770000000000,"clientMessageId":"client-1","turnId":null,"status":"queued"}
    """
private let approval = """
    {"chatId":"deck:chat","turnId":42,"approvalId":9,"title":"Continue?","options":[{"optionId":"yes","name":"Aprovar","kind":"allow_once"}],"expiresAt":1770000060000}
    """

@Test func liveStatusAndApprovalWinOverOlderResponses() throws {
    let decoder = JSONDecoder()
    let message = try decoder.decode(Message.self, from: Data(queued.utf8))
    let page = try decoder.decode(MessagePage.self, from: Data("""
        {"items":[\(queued)],"nextCursor":null,"turn":\(queued),"approval":\(approval)}
        """.utf8))
    var timeline = Timeline()
    let version = timeline.approvalVersion
    timeline.setStatus(.running, for: 42)
    timeline.add(message)
    timeline.resolve(9)
    timeline.reconcile(page, approvalVersion: version)
    #expect(timeline.items.count == 1)
    #expect(timeline.turn?.status == .running)
    #expect(timeline.cursor == 42)
    #expect(timeline.approval == nil)
    timeline.setStatus(.completed, for: 42)
    timeline.add(message)
    #expect(timeline.turn?.status == .completed)
}

@Test func catchUpDoesNotSkipASequenceFromLiveEvents() throws {
    let decoder = JSONDecoder()
    let message = try decoder.decode(Message.self, from: Data(queued.utf8))
    let page = try decoder.decode(MessagePage.self, from: Data("""
        {"items":[],"nextCursor":null,"turn":\(queued),"approval":null}
        """.utf8))
    var timeline = Timeline()
    timeline.add(message)
    timeline.reconcile(page, approvalVersion: timeline.approvalVersion)
    #expect(timeline.cursor == nil)
    #expect(timeline.turn?.seq == 42)
}

@Test func approvalNotificationUsesServerOptionIDs() throws {
    let event = try DeckEvent.decode(method: "approval.requested", data: Data(approval.utf8))
    guard case .approval(let decoded) = event else { Issue.record("Missing approval"); return }
    #expect(decoded.approvalId == 9)
    #expect(decoded.options.map(\.id) == ["yes"])
    #expect(decoded.expiry.timeIntervalSince1970 == 1770000060)
}
