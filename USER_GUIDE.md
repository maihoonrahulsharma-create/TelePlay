# TelePlay — Complete User Guide

TelePlay lets you extract video playlists from your Telegram groups/channels, organize them into subject folders, and stream them smoothly in your browser.

---

## 1. Requirements (One-Time Setup)
- **Windows PC** with an active **Internet connection**
- **Node.js (LTS version)** installed from [https://nodejs.org](https://nodejs.org)

> **Tip:** If Node.js is not installed yet, download the **LTS** installer from `nodejs.org`, install it with default options, and then run `start.bat`.

---

## 2. How to Start the App
1. Open the **TelePlay** folder.
2. Double-click **`start.bat`**.
3. On the very first run, it will automatically install required packages (`npm install`) — wait a few seconds until it finishes.
4. Your default web browser will open automatically at **`http://localhost:3000`**.
5. **Important:** Keep the black `start.bat` terminal window open while watching videos. Do not open two `start.bat` windows at the same time.

---

## 3. Connect Your Telegram Account (First-Time Login)
When you open the app on a new computer, the **Telegram Setup** page will open automatically.

### Step 1: Get Your Free Telegram API ID & API Hash (One-Time)
1. Visit [https://my.telegram.org](https://my.telegram.org) and sign in with your Telegram phone number.
2. Click **API development tools**.
3. Fill in any short App title / Short name (Platform: **Desktop**) and click **Create application**.
4. Copy your **App api_id** and **App api_hash**.

### Step 2 Option A: Mobile + OTP Login (Recommended)
1. Enter your **API ID** and **API Hash**.
2. Enter your **Telegram Mobile Number** with country code (e.g. `+919876543210`).
3. Click **Send OTP**.
4. Check your Telegram app (or SMS) for the login code, enter it in **Telegram OTP Code**, and enter your **2FA Password** if your account has Two-Step Verification enabled.
5. Click **Verify & Connect**.
   - Your session is saved automatically inside `.env` on your computer.
   - You can also copy the generated **Session String** shown on screen as a backup.

### Step 2 Option B: Paste Existing Session String
- If you already saved your Session String from an earlier login, switch to the **Paste Session String** tab, enter your **API ID**, **API Hash**, and **Session String**, then click **Save & Connect**.

---

## 4. Extract Videos from Any Telegram Group or Channel
1. In the left sidebar, click **Extract Videos** (or **Open Video Extractor**).
2. Open the Telegram group/channel you have joined, right-click the **first video message** → **Copy Message Link**, and paste it into **First Video Link**.
3. Copy the **last video message** link and paste it into **Last Video Link**.
4. *(Optional)* Enter a **Playlist / File Name** (e.g. `Science Batch 2025`).
5. *(Optional)* If the channel has a pinned Subject Index post, paste its link into **Index Message Link**.
6. Keep **"Auto-Divide into Subject Folders"** checked if you want videos grouped automatically into folders like **Physics**, **Chemistry**, **Biology**, **Mathematics**, **History**, etc.
7. Click **Extract & Download .txt**.
8. Once extraction finishes:
   - A `.txt` playlist file is automatically downloaded to your computer.
   - Click **Add to Library & Watch** to save the extracted playlist directly into your library and start watching immediately!

---

## 5. Upload Saved `.txt` Playlists
If you already have a `.txt` playlist file:
1. Click **Add .txt list** in the left sidebar (or **Upload .txt** on the Home screen).
2. Select one or more `.txt` files.
3. Confirm the playlist name and click **Save**.
4. Your playlists are saved locally on your computer (`library.json` + browser storage). *(Optional: you can sign in via **Cloud Sync** in the sidebar footer if you want cloud backup.)*

---

## 6. Video Player Shortcuts
- **Space / K**: Play / Pause
- **J / L** or **Double-Tap Left/Right**: Rewind / Forward 10 seconds
- **Left / Right Arrow**: Rewind / Forward 5 seconds
- **Up / Down Arrow**: Volume Up / Down
- **M**: Mute / Unmute
- **F**: Fullscreen
- **< / >**: Decrease / Increase playback speed
- **N / P**: Next / Previous lecture
- **0–9**: Jump to 0%–90% of the video
- **Esc**: Close player

---

## 7. Sharing Safely on a Pendrive
Never copy your active `.env` or `library.json` to someone else's laptop — sharing the same Telegram session across two computers can trigger **`AUTH_KEY_DUPLICATED`** and log you out.

- **Best way to share:** Double-click **`Create_Share_Copy.bat`**. It creates a clean **`TelePlay_Shareable`** folder next to your folder with **zero personal login or playlists**. Copy that `TelePlay_Shareable` folder onto your pendrive.
- **Built-in protection:** Even if a folder with `.env` or `library.json` is copied to another computer, TelePlay checks the computer ID automatically and starts fresh on a different computer so the new user signs in with their own Telegram account.
- **Manual reset:** You can also click **Reset App (Fresh Start)** inside **Telegram Setup** at any time to wipe your session and local library.

---

## 8. Troubleshooting
- **Video fails to play / `406: AUTH_KEY_DUPLICATED`**: Your Telegram session was used in two places at once or logged out. Open **Telegram Setup** → sign in again with **Mobile + OTP Login**.
- **Port 3000 already in use**: You already have a `start.bat` window running. Use the existing window and open `http://localhost:3000`.
- **Node.js not found**: Install Node.js LTS from [https://nodejs.org](https://nodejs.org), restart your terminal/PC, and run `start.bat` again.
