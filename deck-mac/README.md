# Fio Deck for macOS

Fio Deck is a menu bar companion for a Deck-enabled Fio server. It opens a small floating panel without switching apps. The default shortcut is **⌥⌘F**; right-click the menu bar icon to change it. **Esc** hides Deck without cancelling a turn. In chat, **Enter** sends and **Shift+Enter** adds a line break.

## Build and run

On macOS 14 or newer with Swift 6 (Xcode 16 or newer), run from the repository root:

```sh
swift test --package-path deck-mac
bash deck-mac/build-app.sh
open 'deck-mac/.build/Fio Deck.app'
```

The script produces a locally ad-hoc signed app bundle. To install it from a clean build:

```sh
ditto 'deck-mac/.build/Fio Deck.app' '/Applications/Fio Deck.app'
open '/Applications/Fio Deck.app'
```

## Pair and use

1. [Configure the Deck relay and enable Deck for a bot](../docs/deck.md#deploy-and-configure).
2. In `fio setup`, open **Deck → Pair Mac** and generate a new code. In Deck, enter the same `wss://` relay URL and paste the full `serverId.code` string within five minutes. The relay must present a TLS certificate trusted by macOS.
3. Click a bot to filter recent chats, or right-click it and select **New chat**. The **+** menu also creates chats and pairs a server. Pairing another server replaces the current Mac pairing. To revoke server access, use **Deck → Devices** in `fio setup`; **Esquecer pareamento** only removes the local credential.

The paired endpoint, server ID and device token are stored in the macOS Keychain. History and turn state come from Fio on demand; Deck writes no local chat database. The current protocol sends final replies only, so Deck displays an animated processing indicator rather than partial tokens. Deck v1 does not report a separate harness field; unidentifiable bots use a neutral initial avatar.
