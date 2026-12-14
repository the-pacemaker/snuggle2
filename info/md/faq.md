# Snuggle Frequently Asked Questions (FAQ)

> Quick, factual answers about how Snuggle works, privacy, video calling, local movie syncing, and co-op games at https://snuggle07.onrender.com.

## What is Snuggle?
Snuggle (`https://snuggle07.onrender.com`) is a free, browser-based watch-together and co-op hangout web app designed for two people. Inside one private room, both people can stay on an encrypted WebRTC video call while watching YouTube together, playing downloaded movies in sync, or playing cooperative games.

## Do I need to create an account or download an app?
No. Snuggle requires zero registration, zero sign-in, and zero app installation. Open `https://snuggle07.onrender.com/` in any modern mobile or desktop browser, click **Create a Room**, and share the 6-character code or invite link with your partner or friend.

## Is Snuggle free to use?
Yes. All features on Snuggle—private rooms, YouTube watch-together, local movie playback with subtitle sharing, co-op games, and WebRTC video calling—are completely free.

## How does watching downloaded movies together work without uploading?
In Snuggle's Movies room, both users pick the same local video file (`MP4`, `MKV`, `WebM`, or `MOV`) stored on their own devices. The video never uploads to any server; Snuggle plays each local file directly in the browser and synchronizes play, pause, seek, drift correction, and shared `.srt` or `.ass` subtitles over WebSockets.

## Does Snuggle support MKV files and subtitles?
Yes. Snuggle includes client-side Matroska (`.mkv`) support that can remux compatible `.mkv` videos in-browser using `ffmpeg.wasm` and extract embedded text subtitle tracks. You can also load external `.srt` or `.ass` subtitle files (up to 4 MB), which are automatically shared with your partner along with synchronized subtitle timing offsets.

## Are video calls on Snuggle encrypted?
Yes. Snuggle video and audio calls use standard WebRTC peer-to-peer DTLS/SRTP encryption, with STUN and TURN relay fallback for reliable connections across networks. You can minimize the video call into a floating Picture-in-Picture window while watching videos or playing games.

## What games can two people play together on Snuggle?
Snuggle includes two categories of real-time cooperative games where both players share control: cooperative word games (**Wordle**, **Connections**, and **Strands**) and retro NES 2-player co-op arcade games (**Battle City** and **Contra**).

## Does Snuggle work on mobile phones and desktops?
Yes. Snuggle runs in modern browsers across iOS, Android, Windows, macOS, and Linux, featuring responsive layouts, mobile touch controls for retro co-op games, and native mobile share sheets + QR codes for inviting your partner.

## How long do Snuggle room codes stay active?
Rooms remain active while connected and automatically expire after 60 minutes of inactivity when empty.

## How can I report a bug or suggest a feature for Snuggle?
You can contact the Snuggle team directly by email at `snuggle_support@proton.me`.
