# Snuggle Features

> Snuggle combines four synchronized activities in one browser tab: YouTube Watch Together, Local Movie Sync with Subtitle Sharing, Real-Time Co-op Games, and Persistent Peer-to-Peer Video Calling.

## 1. Synchronized YouTube Watch Together (`/youtube/`)

Snuggle lets two people search YouTube, build a shared playback queue, and watch videos simultaneously in lockstep.

- **Built-in YouTube Search & URL Paste:** Search videos directly inside the room or paste any YouTube URL to queue it.
- **Shared Queue Management:** Add, reorder, skip, and remove videos together from the shared room queue.
- **Real-Time Playback Sync:** WebSocket synchronization keeps play, pause, seek positions (threshold-guarded to prevent echo loops), and late-joiner state snapshots aligned.

## 2. Local Downloaded Movie Watch Together (`/movies/`)

Snuggle enables two users who each have the same video file on their own device to watch it together in sync without uploading anything to a server.

- **Supported Formats:** `MP4`, `MKV`, `WebM`, and `MOV` via drag-and-drop or file picker.
- **Client-Side Matroska (`.mkv`) Support:** Includes built-in Matroska parsing and client-side `ffmpeg.wasm` remuxing for browsers that do not natively play `.mkv` containers, plus embedded text subtitle track extraction.
- **Chunked Subtitle Sharing & Offset Sync:** Either person can load a local `.srt` or `.ass` subtitle file (up to 4 MB), which is automatically sent in WebSocket chunks (`24,000` characters per frame) to the partner alongside synchronized subtitle timing offsets.
- **File-Match Verification & Drift Correction:** Displays a friend file-match chip (comparing file name, size, and duration) and performs gentle playback drift checks every 5 seconds.

## 3. Real-Time Co-op Games (`/games/`)

Snuggle provides cooperative browser games where both players control the same live session simultaneously rather than taking passive turns.

- **Word & Puzzle Co-op:** Daily Wordle (keystroke-synced), Connections (CRDT/Lamport-clock synced selection, shuffle order, and guesses), and Strands (real-time path-polyline sync).
- **Retro NES Co-op:** Browser-hosted 60 FPS WebAssembly emulation for Battle City and Contra with WebRTC peer-to-peer lockstep co-op signaling and touch controls for mobile devices.

## 4. Persistent Encrypted Video Call (`/call/` & Room Shell)

Snuggle keeps both users connected face-to-face throughout every activity inside the shared room shell.

- **Picture-in-Picture Floating Video:** Minimize the call to a draggable floating preview window while watching YouTube, movies, or playing games, or expand to full-screen call view anytime.
- **WebRTC Peer-to-Peer Encryption:** Uses standard WebRTC DTLS/SRTP encryption with STUN and TURN relay support so calls work reliably across Wi-Fi and mobile cellular networks.
- **In-Call Controls:** Instant camera toggle, microphone mute/unmute, camera flip on multi-camera mobile devices, view swap, live call duration timer, and audio speaking indicators.

## Feature & Platform Comparison

| Capability | Snuggle (`snuggle07.onrender.com`) |
| :--- | :--- |
| **Account / Sign-Up Needed** | None |
| **Cost** | Free |
| **Max Room Focus** | Designed specifically for 2 people |
| **YouTube Co-Watching** | Yes (integrated search, shared queue, play/pause/seek sync) |
| **Local Video File Co-Watching** | Yes (`MP4`, `MKV`, `WebM`, `MOV`; zero server upload) |
| **Subtitle Sharing** | Yes (`.srt`, `.ass`, MKV embedded text tracks, synced offset) |
| **Co-op Word Games** | Wordle, Connections, Strands (shared real-time control) |
| **Co-op Retro Arcade** | Battle City, Contra (60 FPS WASM + WebRTC co-op) |
| **Video & Audio Calling** | Built-in WebRTC P2P encrypted call with persistent floating PiP |
| **Supported Platforms** | Chrome, Safari, Edge, Firefox on iOS, Android, Windows, macOS, Linux |
