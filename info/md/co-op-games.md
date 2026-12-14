# Snuggle Co-op Games

> Snuggle lets two players share live control of cooperative daily word puzzles and 2-player classic NES arcade games right inside the same browser room and video call.

## Cooperative Word & Puzzle Games

### 1. Co-op Wordle
- **How It Works:** Both players see the same 6-attempt word grid and virtual keyboard. Every letter typed, backspace, or enter submission synchronizes keystroke-by-keystroke via WebSocket (`game_sync` history replay on reconnect).
- **Modes:** Supports today's daily Wordle puzzle as well as random 5-letter word rounds.

### 2. Co-op Connections
- **How It Works:** Players collaborate on the same 4x4 word board to group 16 words into 4 hidden categories.
- **CRDT / Lamport-Clock Synchronization:** Uses Lamport logical clocks across card selections, card shuffle order, and group guesses so both players converge smoothly even on flaky mobile connections.

### 3. Co-op Strands
- **How It Works:** Players trace theme words and the Spangram across a shared letter grid with real-time path-polyline synchronization visible to both partners.

## Cooperative Retro NES Arcade Games

### 4. Battle City (2-Player Co-op Tank Defense)
- **How It Works:** Powered by a custom WebAssembly core (`bcore_bg.wasm`) running at 60 FPS with WebRTC peer-to-peer signaling (`/bcoop-signal`) and explicit 1-Player or 2-Player mode selection.
- **Controls:** Supports both desktop keyboard controls and responsive translucent touch gamepads for mobile play.

### 5. Contra (2-Player Co-op Run-and-Gun)
- **How It Works:** Classic 2-player co-op action synchronized over WebRTC lockstep signaling (`/ccoop-signal`) so Player 1 and Player 2 fight side by side in real time inside the browser.

## Summary of Games on Snuggle

| Game | Category | Player Sync Mechanism | Mobile Touch Support |
| :--- | :--- | :--- | :--- |
| **Wordle** | Daily / Random Word Puzzle | Real-time WebSocket keystroke log | Yes |
| **Connections** | Word Association Puzzle | CRDT / Lamport-clock WebSocket registers | Yes |
| **Strands** | Word Grid Search | Real-time WebSocket path-polyline sync | Yes |
| **Battle City** | Retro NES Tank Co-op | 60 FPS WASM + WebRTC peer-to-peer | Yes (on-screen D-pad & buttons) |
| **Contra** | Retro NES Action Co-op | 60 FPS WASM + WebRTC lockstep sync | Yes (on-screen gamepad) |
