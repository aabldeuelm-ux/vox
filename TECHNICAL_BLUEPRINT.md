# VOX Technical Blueprint

## Stack

Web: Next.js + TypeScript target (this prototype uses Express + plain HTML/CSS/JS). Mobile: Expo/React Native. API: Node/Fastify target (this prototype currently uses Express). Cloud: Neon PostgreSQL, Neon Managed Better Auth, Data API with RLS where enabled. AI: Groq. STT: Groq Whisper. TTS: native device voices initially. Document reading: Groq AI explainer; no local OCR in this prototype.

## API

- `GET /api/health` — AI, Neon database and Neon Auth configuration status; never returns secret values.
- `GET /api/session` — managed Neon session and effective storage mode (`local` or `neon`).
- `POST /api/auth/sign-in/email`, `/api/auth/sign-up/email` — Express proxy to Neon Managed Better Auth; passwords remain with Neon. `POST /api/auth/sign-out` clears local state and all prefixed Neon Auth cookies unconditionally; upstream revocation is best-effort and failures cannot block sign-out.
- `GET /api/state` — signed-in user's profile, preferences, reminders, contacts and conversations.
- `PUT /api/state` — validated full-snapshot write, scoped by the server to the signed-in Neon user id.
- `DELETE /api/state` — deletes only the signed-in user's VOX rows.
- `POST /api/assistant` — workspace-routed Groq assistant (`general|farm|access|fix`).
- `POST /api/chat` — Groq multilingual assistant and document follow-ups.
- `POST /api/transcribe` — Groq Whisper transcription.
- `POST /api/analyze-image` — Groq vision analysis.
- `POST /api/explain-document` — Groq image/text document explanation.
- `POST /api/explain-pdf` — server-side text extraction (`pdf-parse`) then the shared document explainer; text-based PDFs up to 8 MB / 5 pages.

## Chat

`{"message":"Explain this bill","language":"Kannada","history":[],"workspace":"access"}`

## Transcription

`{"audio":"data:audio/webm;base64,...","mimeType":"audio/webm","language":"kn"}`

## Image analysis

`{"image":"data:image/jpeg;base64,...","mimeType":"image/jpeg","task":"document","language":"Hindi"}`

## Persistence

`neon/migrations/0001_vox_core.sql` creates `vox_profiles`, `vox_settings`, `vox_reminders`, `vox_contacts` and `vox_conversations`, keyed by the Neon Auth user id. The server validates all incoming records, caps list sizes and message length, and filters every query by the session user id. If the Data API is enabled, the migration also enables RLS policies using `auth.user_id()`; these are defense in depth, not the only boundary. Local mode uses browser `localStorage` and stays available with no Neon settings. Document files, extracted PDF text and pasted document text are processed in memory only and are never written to Neon.

## Feature boundaries

Workspaces: General for everyday questions, Farm for agriculture with local-verification warnings, Access for tool routing, Fix for safe troubleshooting. Routing is explicit from the UI or inferred from keywords on the server; no fake answers when the key is absent.

Document: AI explanation with dates, amounts, next steps and uncertainties; review-before-save reminder suggestions. PDFs are text-extracted server-side before explanation; scanned/image-only PDFs are reported as unsupported because the single-image vision route cannot safely analyze all pages; no local OCR.

Vision: objects, signs, currency denomination (no authenticity guarantee), scene description (no safe-route guarantee).

Health: read/organize printed information only; no diagnosis, dose inference or treatment recommendation.

Digital: draft messages and guide apps; WhatsApp draft opens only after user review and confirmation; no automatic send/payment.

Reminders/history/contacts/preferences: local by default; optional Neon sync per account after managed sign-in. Alerts only while the page is open.

Trusted contacts: granular consent, audit trail and revocation required.

## Security

Never expose Groq keys, `DATABASE_URL` or `NEON_AUTH_COOKIE_SECRET` to clients. The browser talks only to the Express API. Use HTTPS in production so Neon Auth cookies are accepted, enable email verification in the Neon Console, keep RLS policies enabled for Data API exposure, enforce file limits and per-user quotas, redact logs, and implement export/deletion and retention jobs.

## Release gates

TalkBack/VoiceOver, keyboard and screen-reader tests; native-speaker evaluation across eight languages; noisy-audio and low-quality-image testing; malicious-document/prompt-injection testing; live Neon Auth, migration and RLS authorization tests with real credentials; cookie behavior over HTTPS; monitoring, backups and rollback.
