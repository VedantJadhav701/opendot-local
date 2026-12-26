# OpenDot-local

A local-first, privacy-respecting personal AI desktop agent that runs on your computer using Ollama.

🌐 **Website & Documentation**: [https://opendot-local.vercel.app/](https://opendot-local.vercel.app/)

---

## 🎬 Demo

<p align="center">
  <img src="app-images/app-demo.gif" width="100%" alt="OpenDot-local Auto-Playing Demo" />
</p>

---

## 📥 Download

Prebuilt installers are attached to every tagged release:

- **Windows Installer**: [Download latest `.exe` from GitHub Releases](https://github.com/VedantJadhav701/opendot-local/releases)
- **macOS Installer (Experimental)**: [Download latest `.dmg` from GitHub Releases](https://github.com/VedantJadhav701/opendot-local/releases)

> [!NOTE]
> Because Windows installers are currently community-built and unsigned, Windows Defender SmartScreen may display an "unrecognized app" warning. Click **More info**, then **Run anyway**. Free open-source code signing is planned. On macOS, right-click the app and choose **Open**.

---

## 💻 Requirements

- **Operating System**: Windows 10/11 (64-bit), macOS 12+ (Apple Silicon or Intel), or Linux
- **Memory**: 8 GB RAM minimum (16 GB+ recommended for 7B+ models)
- **Ollama**: Installed and running locally ([ollama.com/download](https://ollama.com/download))
- **Node.js**: v22.5.0 or higher (for building from source)

---

## ⚡ 3-Step Quick Start

1. **Install and start Ollama**:
   Download from [ollama.com/download](https://ollama.com/download) and verify it is running at `http://127.0.0.1:11434`.
2. **Launch OpenDot-local**:
   Run the installed application or `pnpm dev`.
3. **Follow the Onboarding Wizard**:
   The built-in setup wizard verifies Ollama, inspects your hardware, downloads a recommended model with a progress bar, tests your browser engine, and runs your first task.

---

## 🔒 What Leaves Your Computer

> Your chats, files, folders, memory and the AI model stay on your computer. When you ask for web search or to open a page, only the search words and the page requests go out, like any browser. Optional Cloud Boost sends your prompts to the provider you choose, and it is off by default.

Specifically:
- **Search words**: Sent to search engines when using web search.
- **Web page requests**: Outbound HTTP/HTTPS requests to websites you ask the agent to inspect, including page assets.
- **Model downloads**: Ollama contacts its own registry when pulling models.
- **Optional Cloud Boost**: Prompts are sent only to the provider you explicitly configure in Settings (off by default).
- **Connected accounts**: If you connect email, calendar or GitHub, this computer talks to that provider directly. There is no broker.
- **Optional phone notifications**: If you turn them on, the dot's name (and the message, only if you choose) goes to the ntfy server you pick, so it can reach your phone. Off by default.

---

## 🛠 Run from Source

```bash
# Clone the repository
git clone https://github.com/VedantJadhav701/opendot-local.git
cd opendot-local

# Install dependencies (Node >= 22.5 required)
pnpm install

# Run type checks and tests
pnpm run check

# Launch the development server
pnpm dev
```

Open [http://127.0.0.1:3100](http://127.0.0.1:3100) in your browser.

To package the standalone desktop app:
```bash
# Prepare and build Windows installer
pnpm desktop:build:win

# Prepare and build macOS DMG
pnpm desktop:build:mac
```

---

## ❓ Troubleshooting

- **Ollama not found**:
  Ensure Ollama is running in your system tray or terminal (`ollama serve`). You can verify in your browser at `http://127.0.0.1:11434`.
- **Model is slow or unresponsive**:
  Large models require significant RAM or GPU VRAM. In Settings or First-Run, choose a smaller model (such as `qwen3:4b-instruct-2507-q4_K_M`) that fits comfortably within your hardware.
- **Windows SmartScreen warning**:
  Click **More info** and select **Run anyway**.
- **Antivirus or Firewall flags**:
  OpenDot-local binds exclusively to loopback (`127.0.0.1:3100`). If your local firewall alerts you to Node.js or Electron opening a port, allow local network loopback access.

---

## 📬 Email, Calendar and GitHub

Connect these in **Settings → Connectors**. They talk straight from your computer to the provider, with no broker, and your credentials are stored encrypted.

- **Email** (Gmail, Yahoo, iCloud, Fastmail or any IMAP server): search, read and send with an app password. Outlook.com is not supported.
- **Calendar** (read only): paste your calendar's private ICS link.
- **GitHub**: read repositories, issues and pull requests, create issues and comment, with a fine-grained token.

**Triggers** wake a dot on a new email, a new GitHub issue or pull request, or before a calendar event. They are checked every minute while the app is running.

Sending email and writing to GitHub ask for your approval unless you add a rule that allows them. After a dot reads your mail, calendar or GitHub, it also asks before browsing or searching in the same turn.

## 🛡 How the Agent Is Kept in Check

Small local models make mistakes, and a web page or email can contain text written to trick them. OpenDot-local doesn't rely on the model noticing. These checks are ordinary code around it:

- **Outside text stays marked.** Pages, emails, files and messages from other dots are labelled as data. Once a dot has read any, saving to memory, writing files, running commands and creating routines ask you first. The mark survives restarts and hand-offs between dots.
- **Private text doesn't leave unasked.** After a dot reads your mail, calendar or GitHub, sending anything out in the same turn needs your approval. In later turns it asks when words from a private answer turn up in a search or link.
- **Saved passwords only go to their own site**, over https.
- **Wrong tool calls are repaired or explained**, never run with missing arguments. Every tool has a time limit, and a run that gets nowhere is ended.
- **Approvals wait safely.** They survive a restart and can't run twice. If the app closes in the middle of something, the chat says what was in progress.

The rules for each tool are in one table, [tool-policy.ts](src/server/agent/tool-policy.ts). The attack tests run with `pnpm test harness`; [bench/harness-live.ts](bench/harness-live.ts) tries them on a real local model.

What this doesn't do: the model can still be talked into a wrong *answer* by a page it reads, and approving a card runs what the card says. Read it before you approve.

## 📱 Use It From Your Phone

Turn on **Settings → Phone** and scan the code with your phone. The phone becomes a remote: you chat and approve actions on it, and the work runs on your computer, using its GPU.

- Your phone must be on the same Wi-Fi, and the computer must be awake with OpenDot open.
- The connection is encrypted with a certificate your computer makes for itself, so the phone warns once that the connection is not private. Check the address matches and continue.
- Only paired phones get in. Each pairing code works once, for 10 minutes. Remove a phone in Settings and it is cut off at once.
- Pairing and removing phones can only be done on the computer.
- **Android app:** in **Settings → Phone**, choose **Get the Android app** and scan the code to install it from your computer. Then tap **Scan the code** in the app and **Pair a phone** on the computer. The app trusts your computer's own key, so there is no warning, and it shows approvals as notifications with **Approve** and **Decline** buttons while you are on your Wi-Fi, without any outside service. To build it yourself: `pnpm android:build` (needs Android Studio and your own signing key in `android/keystore.properties`).
- **Notifications away from home:** to get a buzz when a dot needs approval, even with the phone locked or away from home, turn on **Notifications on your phone** in the same place and subscribe to the shown topic in the free [ntfy](https://ntfy.sh) app. By default the notification says only which dot needs you. You can use your own ntfy server.
- On Windows, allow OpenDot on **private** networks when asked. Phone access listens on port 3101 (change it with `OPEN_DOT_PHONE_PORT`).

---

## 📄 License & Attribution

- Released under the [MIT License](LICENSE).
- Upstream Copyright (c) 2025 Composio Community.
- Modifications Copyright (c) 2026 Vedant Jadhav.
- See [NOTICE.md](NOTICE.md) and [CITATION.cff](CITATION.cff) for citations and provenance details.
- Not affiliated with OpenAI or Ollama.
