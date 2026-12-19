# TubePilot

A free iPhone app for your YouTube channel:

- **🚀 Autopilot**: pick one video and TubePilot uploads the **full-length video plus 3 Shorts cut from different parts of it** (never the same moment twice) to your channel. Each Short's description links to the full video. You can release the Shorts all at once or one a day.
- **Metadata removal**: before *every* upload, it strips GPS location, phone make and model, recording dates, Apple's hidden metadata and the original file name. There's no re-encoding, so quality is identical.
- **Upload**: upload from your Camera Roll, with title, description, tags, scheduling and a custom thumbnail.
- **AI optimizer**: looks at your video's frames and notes, then writes 5+ titles, a description, tags, thumbnail text, a hook script, a pinned comment and watch-time tips. A free title score checks every title as you type.
- **Shorts maker**: finds the best moments in a long video, frames them vertically (9:16) with a hook caption and progress bar, renders them on your phone, and sends them straight to Upload.
- **The Council**: five AI advisors (Contrarian, First Principles, Expansionist, Outsider, Executor) answer on their own, review each other anonymously, and a chairman gives one verdict. It follows Karpathy's LLM Council method, as adapted in the `llm-council-skill` Claude Code skill.
- **Channel**: subscribers, 28-day views, watch hours, average view duration and net subs. It also flags 🔥 videos that beat your average and can write an AI growth plan from your real numbers.

It's a web app you add to your Home Screen. It opens full screen like a normal app, with no App Store and no $99/year developer fee.

---

## What's free and what isn't

| Part | Cost |
|---|---|
| The app, hosting on GitHub Pages | Free |
| YouTube uploads and stats (Google API) | Free (daily quota of about 6 uploads by default) |
| Shorts moment finder, rendering, title score, checklist | Free, runs on your phone |
| AI features (optimizer, AI Shorts picks and hooks, Council, growth plan) | Optional. Pay-as-you-go to Anthropic with your own Claude API key. The Model setting picks Opus, Sonnet or Haiku. Haiku is the cheapest; a Council run makes 11 calls. |

---

## Setup (about 15 minutes, once)

### 1. Put the app online (free)
1. Create a **public** GitHub repository and upload everything in this folder, including the hidden `.github` folder.
2. In the repository, go to **Settings → Pages → Build and deployment → Source: GitHub Actions**.
3. Open the **Actions** tab: "Deploy app to GitHub Pages" runs on every push and takes about a minute. If it hasn't run, open it and tap **Run workflow**.
4. Your app is now at `https://YOUR-NAME.github.io/REPO-NAME/`.

### 2. Get a Google OAuth Client ID (free)
1. Go to <https://console.cloud.google.com/> and create a project.
2. **APIs & Services → Library**: enable **YouTube Data API v3** and **YouTube Analytics API**.
3. **APIs & Services → OAuth consent screen**: choose External, fill in the app name and your email. Under **Test users**, add the Google account that owns your channel.
4. **APIs & Services → Credentials → Create credentials → OAuth client ID**:
   - Type: **Web application**
   - Authorized JavaScript origins: `https://YOUR-NAME.github.io`
   - **Authorized redirect URIs**: your exact app address, including the trailing slash, e.g. `https://YOUR-NAME.github.io/REPO-NAME/`
5. Copy the Client ID (it ends in `.apps.googleusercontent.com`).

### 3. Install on your iPhone
1. Open your app URL in **Safari**.
2. Tap **Share → Add to Home Screen**.
3. Open TubePilot from the Home Screen, go to **Settings**, paste the Client ID and tap **Save**.
4. Tap **Sign in with Google** (top right) and choose the Google account, and the channel if you have several, that you want to upload to. The button then shows your channel name, so you always know where uploads go.
5. Optional: paste a Claude API key from <https://console.anthropic.com/> to turn on the AI features.

---

## ⚠️ Important: the "private (locked)" rule

YouTube locks videos that are uploaded through a **new, unverified** Google API project to **private**. That's YouTube's rule for every third-party upload tool, not a bug in this app.

To make API uploads public:
- Apply for the free **YouTube API Services audit**: <https://support.google.com/youtube/contact/yt_api_form>. Approval usually takes a few weeks.
- Until then, upload with TubePilot, then open the YouTube Studio app and switch the video to Public, or just use TubePilot for Shorts creation, titles, thumbnails, Council and stats, and post from the YouTube app.

Other limits:
- Custom thumbnails need a **phone-verified** channel (youtube.com/verify).
- The default quota is 10,000 units a day, and one upload costs about 1,600, so roughly 6 uploads a day. You can request more in Google Cloud.
- Keep the app open during uploads and Shorts rendering. iOS pauses background web apps. For long jobs, set **Settings → Display & Brightness → Auto-Lock → Never** (set it back after).
- Videos over 15 minutes need a verified channel (youtube.com/verify).
- "1 per day" Shorts scheduling only applies when visibility is **Public**. Private and Unlisted Shorts are never auto-published.
- Shorts render in real time, so a 30-second Short takes about 30 seconds.
- For very large videos (over about 600 MB), the moment finder spreads clips evenly instead of analysing audio, to save phone memory.

## Using Autopilot
1. **Sign in** with Google (top right).
2. Type **one line** about the video.
3. Tap **Choose video**. With **⚡ Fully automatic** on (the default), that's the last tap: TubePilot removes the metadata (and shows a "Removed" list), writes titles, cuts the Shorts from different parts, and uploads the full video plus the Shorts to your channel.
4. Keep the app open with the screen on until it says **All done**.

Turn **Fully automatic** off if you want to check titles first: you'll get "Prepare only" and then "Render & upload everything".
Google sign-ins last 1 hour. If one runs out, or the app closes, the finished Shorts stay saved on your phone: sign in again and tap **Upload waiting Shorts**.


### MP3 + picture → video
Upload tab → **🎵 Or make a video from an MP3 + picture**. Choose the audio and a picture, pick the shape (16:9, 9:16 Short or square), add a title and tap **Make video**. With **Upload straight to YouTube** on (the default), it is uploaded to your channel as soon as it's made. Only the sound and the picture's pixels are used, so MP3 tags and photo EXIF (location, phone, dates) never reach YouTube. Making the video takes as long as the audio plays, so keep the app open.
In **Autopilot**, open **🎵 No video? Use an MP3 + picture instead**, choose the audio and picture and tap **Make video + Shorts & upload**: it makes the full video, cuts Shorts from different parts of the song (loudest parts first) and uploads them all.

## Honest note on growth
No app can guarantee subscribers. TubePilot handles the things that move the numbers: packaging (titles and thumbnails), hooks and retention, a steady supply of Shorts, consistency, and learning from what already works. What you put in front of the camera is still up to you.

## Privacy
Every video has its location, device and date metadata removed before upload. Your Client ID, Claude key and Google sign-in are stored only on your phone, in the browser's local storage. Video files go straight from your phone to YouTube. AI features send your notes and a few low-resolution frames to Anthropic.

### Clean up titles (Channel tab)
**🏷 Clean up titles** loads every video on your channel and removes artist names and feature credits from titles and descriptions ("M Huncho – Midnight In Mayfair" → "Midnight In Mayfair"), optionally adding " - your channel name". You check and can edit each one; only ticked videos are renamed, and tags and settings stay the same. It needs the "manage your YouTube videos" permission, so the app asks you to sign in once more the first time. Each rename uses 50 of YouTube's 10,000 free daily API units.

### New thumbnails (Channel tab)
**🖼 New thumbnails** makes a fresh 1280×720 thumbnail for every video: the song name (artist names removed) on artwork the app draws (city at night, gold, neon, smoke) or on your own pictures, with your channel name. **✨ Let AI design them** picks a style, colour and short text per song with your Claude key. Tick the ones to replace and tap **Replace ticked thumbnails**. Shorts are unticked by default. Needs a phone-verified channel (youtube.com/verify); each replacement uses 50 API units.

New uploads have artist names removed from their titles and descriptions automatically (Settings → "Remove artist names from new uploads" to switch off).

### Shorts from an MP3 + photos (Shorts tab)
Open **🎵 Or use an MP3 + photos**, choose the song and one or more photos, type the song name and tap **Find best moments** (loudest parts first, each from a different part of the song). Each Short uses the next photo. Render one to check it, or tap **Make all & upload to YouTube**. Every Short, from a video or an MP3, has its metadata removed before saving or uploading; MP3 Shorts only ever contain the sound and the photos' pixels, so no EXIF, location, tags or dates.
