# Continuous AI Practice Scanner

Minimalist, mobile-first continuous live camera practice scanner with local Tesseract.js OCR, structured MCQ recognition, IndexedDB persistence, and server-side NVIDIA NIM API (`nvidia/nemotron-3.5-super-vl-120b-a12b`) explanations.

## Architecture

- **Live Camera & Local Vision Pipeline (`src/components/ContinuousScanner.tsx`, `src/services/vision/localVisionPipeline.ts`)**:
  - Uses `navigator.mediaDevices.getUserMedia()` with rear-camera preference on mobile.
  - Keeps video 100% local in the browser—video streams are never sent to the AI backend.
  - Samples frames on a configurable interval, resizes & enhances frames on an offscreen canvas, and runs a persistent `tesseract.js` OCR worker.
- **MCQ Recognition & Cost Optimization (`src/utils/mcqParser.ts`)**:
  - Extracts question stems and `A`/`B`/`C`/`D` answer choices without fabricating missing options.
  - Rejects arbitrary non-question text before making any API requests.
  - Normalizes extracted text, computes stable `fp_*` fingerprints, detects flicker vs. material content changes, enforces session request caps and cooldown throttling, and caches previous results in IndexedDB.
- **Server-Side NVIDIA API (`server/app.ts`, `server/practiceHandler.ts`, `server/nvidiaService.ts`)**:
  - `POST /api/practice/analyze` accepts `{ question, options }` or `{ imageBase64, mimeType }` and returns `{ hasQuestion, question, options, correctOption, answer, explanation, confidence, ambiguity, isIncomplete }`.
  - Calls the OpenAI-compatible NVIDIA NIM endpoint (`https://integrate.api.nvidia.com/v1/chat/completions`), validates JSON responses, enforces timeouts and bounded retries, rate limits requests, and keeps `NVIDIA_API_KEY` strictly server-side.
- **IndexedDB Persistence (`src/services/storage/indexedDbAdapter.ts`)**:
  - Automatically stores completed practice analyses (`question`, `options`, `correctOption`, `answer`, `explanation`, `confidence`, `processingDurationMs`, `timestamp`) locally in IndexedDB with search and deletion.

## Setup

1. Install dependencies:
   ```bash
   npm install
   ```

2. Configure environment variables (`.env` from `.env.example`):
   ```env
   NVIDIA_API_KEY=your_nvidia_api_key_here
   NVIDIA_API_BASE_URL=https://integrate.api.nvidia.com/v1
   NVIDIA_MODEL=nvidia/nemotron-3.5-super-vl-120b-a12b
   PORT=3000
   ```

3. Run in development:
   ```bash
   npm run dev
   ```

4. Run unit tests, type checks, and production build:
   ```bash
   npx --yes tsx --test server/nvidiaService.test.ts src/utils/mcqParser.test.ts
   npm run lint
   npm run build
   ```

## Vercel Deployment

`vercel.json` and `/api/*.ts` serverless endpoints (`api/health.ts`, `api/practice/analyze.ts`, `api/[...slug].ts`) are configured for Vercel deployment:

1. Push the repository to GitHub/GitLab/Bitbucket and import it into Vercel (Vite preset, build command `npm run build`, output directory `dist`).
2. Add `NVIDIA_API_KEY` (and optionally `NVIDIA_API_BASE_URL` and `NVIDIA_MODEL`) in **Project Settings → Environment Variables**.
3. Deploy. Vercel serves the Vite frontend from `dist/` over HTTPS and routes `/api/health` and `/api/practice/analyze` to Node.js serverless functions.
