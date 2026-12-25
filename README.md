# TelePlay

**TelePlay** is an all-in-one local Telegram Video Extractor and Streaming Player with subject-wise folder organization, smooth buffered streaming, keyboard shortcuts, and automatic session isolation across computers.

---

## Quick Start

1. **Install Node.js (LTS)** from [https://nodejs.org](https://nodejs.org) (one-time per computer).
2. Double-click **`start.bat`**.
   - On the first run, it automatically installs dependencies (`npm install`) and opens **`http://localhost:3000`** in your browser.
3. On the **Telegram Setup** screen:
   - Get your own free **API ID** and **API Hash** from [https://my.telegram.org](https://my.telegram.org) (**API development tools**).
   - Sign in directly in the browser using **Mobile + OTP Login** (or paste an existing **Session String**).
4. Open **Extract Videos**, paste the first and last message links of any Telegram group/channel you have joined, and click **Extract & Download .txt** → **Add to Library & Watch**.

---

## Features

- **In-Browser Telegram Login:** Sign in via Mobile Number + OTP (with 2FA support) or Session String — no terminal commands required.
- **Built-in Video Extractor:** Paste first & last `t.me/...` links to extract all videos into `.txt` playlists.
- **Subject-Wise Auto-Grouping:** Automatically organizes lectures into folders (Physics, Chemistry, Biology, Mathematics, History, etc.) using captions, filenames, pinned index posts, or forum topics.
- **Smooth Streaming Engine:** Parallel 512KB MTProto chunk pre-fetching, 4MB range alignment, thumbnails, resume progress, and speed control (`0.25x` – `3x`).
- **Fresh-Start Portability:** Each computer runs with its own `.env` and `library.json` (`machineId` protection ensures copied folders never leak your Telegram session).

See [USER_GUIDE.md](USER_GUIDE.md) for the complete walkthrough and keyboard shortcuts.
