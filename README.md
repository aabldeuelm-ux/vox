# VOX — Intelligence that listens

VOX is a voice-first, multilingual accessibility assistant prototype for blind/low-vision users and older adults. This build uses **Neural Minimalism**: midnight navy, electric violet, a central voice orb, responsive layouts, and a high-contrast light theme.

## Included in this build

- Responsive web/PWA interface with Home, dedicated General/Farm/Access/Fix workspaces, Voice Space, Documents, Vision Studio, Health Space, Digital Companion, Reminders, Trusted Contacts, and Accessibility Settings.
- Eight language choices: English, Hindi, Kannada, Tamil, Telugu, Malayalam, Marathi, Bengali.
- Groq-backed chat, workspace routing, document explanation, image understanding, and audio transcription through server-side endpoints. `GROQ_API_KEY` is never sent to browser code.
- Browser speech recognition and speech synthesis as device-dependent fallbacks.
- Document explainer for JPG/PNG/WEBP images, text-based PDFs (up to 8 MB and 5 pages), or pasted text, with dates, amounts, next steps, follow-up questions, and review-before-save reminder suggestions. Message drafting and local reminders/contacts remain device-local.
- Three interface profiles: standard, blind/low vision, and elderly/simplified.
- Reduced motion, larger text, high contrast, semantic labels, keyboard focus, and mobile navigation.
- Optional Neon PostgreSQL storage with Neon Managed Better Auth sign-in. Profiles, preferences, reminders, trusted contacts and short chat history can sync per account. Uploaded documents are never saved to Neon. Local mode remains fully usable when Neon settings are absent.

## Run locally

Requirements: Node.js 20+ recommended. PDF text extraction uses `pdf-parse` (pinned in `package.json`); scanned or image-only PDFs are reported as unsupported rather than analyzed.

```bash
npm install
cp .env.example .env
# Open .env and add your Groq API key to GROQ_API_KEY
npm run check
npm start
```

Open http://localhost:8080. The header and Settings page show live AI, storage and account status.

AI features need a valid `GROQ_API_KEY` on the server. Without it, AI pages show a clear configuration message and the rest of VOX remains usable.

To enable Neon cloud storage:

1. Create a Neon project, enable **Managed Better Auth** in the Neon Console, and copy the project **Auth URL**.
2. Copy your Neon connection string into `DATABASE_URL` in the server-side `.env`. Never put it in browser code.
3. Copy the Auth URL into `NEON_AUTH_BASE_URL`. Generate `NEON_AUTH_COOKIE_SECRET` with `openssl rand -base64 32`.
4. Run `neon/migrations/0001_vox_core.sql` in the Neon SQL Editor. It creates VOX tables and, when the Data API is enabled, per-user RLS policies.
5. Restart the server. Settings → **Neon account & cloud storage** now offers sign-in/up. Each account can read and write only rows carrying its own Neon user id; the Express API enforces this with the managed session.

If any Neon setting is missing or still a placeholder, VOX stays in local storage mode and says so in the UI.

If sign-in returns **“Project config not found”**, the `NEON_AUTH_BASE_URL` points to a Neon branch whose Managed Better Auth project configuration is absent (`neon_auth.project_config` has no row). Re-enable Managed Better Auth in the Neon Console for that branch, copy the current Auth URL into `NEON_AUTH_BASE_URL`, and restart VOX. VOX does not create or modify that configuration. Sign-out always clears local state and Neon Auth cookies, even if the account no longer exists. This build has not been live-tested with a restored project configuration.

**Keep the Groq key in `.env` on the server only. Never put it in `public/`, frontend JavaScript, a Git commit, or a screenshot.** Do not send the key in chat. If it has ever been exposed, rotate it in the Groq console.

## Vercel deployment

`vercel.json` declares the Express framework. Vercel detects `server.js`, runs the Express app as one Node.js function, and serves files from `public/**` through Vercel's CDN. Vercel ignores `express.static()`, so do not rely on it in production; the local server still uses it for `npm start`.

Set these as Vercel Project Environment Variables (names only; keep values in Vercel's secret store, never in Git):

- `PORT`
- `NODE_ENV`
- `GROQ_API_KEY`
- `GROQ_CHAT_MODEL`
- `GROQ_VISION_MODEL`
- `GROQ_STT_MODEL`
- `DATABASE_URL`
- `NEON_AUTH_BASE_URL`
- `NEON_AUTH_COOKIE_SECRET`

`.env` remains local-only and ignored by Git. Configure Neon Auth callback/redirect origins for the deployed HTTPS domain.

### Request-body size

VOX currently accepts image/PDF requests up to 8 MB and JSON/audio requests up to 12 MB. Vercel Functions accept request bodies up to 4.5 MB by default, so the existing limits need the Node.js 20 MiB request-body beta to work unchanged. That beta requires fluid compute, Performance (4 GB) function memory (Pro/Enterprise), and `VERCEL_SUPPORT_LARGE_REQUEST_BODY` set to `1` for the target environments before redeploying. This repository does not enable that flag or alter those limits.

## Environment

```env
PORT=8080
NODE_ENV=development
GROQ_API_KEY=your_groq_api_key_here
GROQ_CHAT_MODEL=openai/gpt-oss-20b
GROQ_VISION_MODEL=meta-llama/llama-4-scout-17b-16e-instruct
GROQ_STT_MODEL=whisper-large-v3-turbo

# Server-side only
DATABASE_URL=postgresql://user:password@your-neon-host.neon.tech/neondb
NEON_AUTH_BASE_URL=https://ep-xxxx.neonauth.us-east-1.aws.neon.tech/neondb/auth
NEON_AUTH_COOKIE_SECRET=your_neon_auth_cookie_secret_here
```

The placeholder values are not credentials. Replace `GROQ_API_KEY` with your real Groq key for AI features, and replace all three Neon values together to enable cloud sync. Keep them server-side only: `DATABASE_URL` and `NEON_AUTH_COOKIE_SECRET` must never appear in `public/`, browser JavaScript, logs, commits or screenshots. `/api/health` reports which pieces are configured without printing their values. Model availability and account access can change; set the Groq model variables to models currently enabled for your account.

## API

- `GET /api/health` — server and configuration status (no secret values).
- `GET /api/session` — Neon Auth session and effective storage mode (`local` or `neon`).
- `POST /api/auth/sign-in/email`, `/api/auth/sign-up/email` — server-side proxy to Neon Managed Better Auth. `POST /api/auth/sign-out` always clears local VOX state and Neon Auth cookies even if the upstream account is gone; upstream revocation is best-effort.
- `GET /api/state` — signed-in user's profile, preferences, reminders, contacts and conversations from Neon.
- `PUT /api/state` — replaces only the signed-in user's VOX rows with a validated snapshot; short chat messages only, no document files or extracted text.
- `DELETE /api/state` — deletes only the signed-in user's VOX rows.
- `POST /api/explain-document` — `{ "image": "data:image/jpeg;base64,...", "language": "English" }` or `{ "text": "...", "language": "English" }`; returns a plain-language summary with dates, amounts, next steps and uncertainties. Images are JPG/PNG/WEBP up to 8 MB; pasted text is limited to 20,000 characters. Images/text are sent to the configured AI provider and are not stored by VOX.
- `POST /api/explain-pdf` — `{ "pdf": "data:application/pdf;base64,...", "language": "English" }`; extracts selectable text server-side and reuses the document explainer. PDFs are limited to 8 MB and 5 pages; extracted text is limited to 20,000 characters. Scanned/image-only, password-protected, and malformed PDFs return a clear unsupported message. PDFs are not stored by VOX.
- `POST /api/assistant` — `{ "message": "...", "language": "English", "history": [], "workspace": "general|farm|access|fix" }`; routes to a dedicated workspace, or infers one from keywords when omitted. Returns the workspace used.
- `POST /api/chat` — `{ "message": "...", "language": "English", "history": [], "workspace": "general|farm|access|fix" }`; legacy/general chat endpoint used by document follow-ups.
- `POST /api/analyze-image` — `{ "image": "data:image/...;base64,...", "task": "document|medicine|object|currency|scene|expiry", "language": "English" }`.
- `POST /api/transcribe` — `{ "audio": "data:audio/...;base64,...", "mimeType": "audio/webm", "language": "en" }`.

## Important implementation boundaries

This is a substantial functional **web prototype**, not yet a production-certified or fully deployed product. The document explainer is AI document reading, not local OCR: images, PDFs and pasted text are sent to the configured AI provider and are not saved by VOX. PDF support covers text-based PDFs up to 8 MB and 5 pages; scanned/image-only PDFs are reported as unsupported because the current single-image vision route cannot safely analyze all pages. Save one page as an image if you need AI vision reading. AI features require a valid Groq key, working model access, network connectivity, and supported browser APIs. Speech recognition and read-aloud vary by browser, OS, installed voices and language; typed input always works. Without Neon sign-in, conversations, reminders, contacts and preferences persist only in this browser profile and are removed if browser data is cleared. With Neon sign-in, profiles, preferences, reminders, contacts and short chat messages sync to the signed-in account; document uploads, extracted text and long pasted content are never written to Neon. Alerts fire only while the page is open; VOX cannot notify you when the app is closed. Trusted contacts have no automatic notification, health sharing or location sharing. WhatsApp opens a reviewed draft only after confirmation; VOX never sends it. The mobile folder is a starter note, not a completed native Expo app.

## Safety and privacy

- Medicine reading transcribes visible label information only. It must not diagnose, prescribe, or infer doses.
- Currency analysis estimates visible denomination; it does not authenticate notes.
- Visual descriptions do not guarantee safe navigation or hazard detection. Use a cane, guide dog, mobility training, or trusted assistance as appropriate.
- VOX drafts messages and opens a WhatsApp draft only after you review and confirm. It does not send messages or execute payments.
- Images and prompts are sent to your configured server and then to Groq for inference. Avoid uploading sensitive material unless you have appropriate consent and understand the processing.
- Neon Auth sign-in and server-enforced per-user filtering are implemented, but live behavior with real credentials is unverified here. Before real-user or production use, verify RLS roles and grants, email verification, cookie behavior over HTTPS, rate limits, data retention/export/deletion, audit trails, monitoring, backups, incident response, and a privacy review. Document files remain temporary by design.

## Validation still required before release

1. Test each of the eight languages with native speakers, especially speech-to-text and device TTS.
2. Test with blind/low-vision and older users using NVDA, VoiceOver, and TalkBack; verify WCAG 2.2 AA requirements.
3. Validate all Groq model IDs, workspace routing and error handling against the actual account. No AI replies are simulated when the key is absent.
4. Verify Neon sign-in, migration, RLS and per-user state APIs with real credentials; keep the document file lifecycle temporary.
5. Build and test the native Expo app; validate camera, microphone, notifications, and background behavior.
6. Run security, privacy, accessibility, load, and safety reviews. Do not position this prototype as a replacement for clinical, financial, or mobility support.
