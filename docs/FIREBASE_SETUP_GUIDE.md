# Firebase + React + Chrome MV3 Extension Setup Guide

This guide documents how **Forager** is wired to Firebase (Hosting, Authentication, Cloud Firestore, App Check, and Firebase AI Logic) across both a **deployed web app** and a **Chrome / Brave Manifest V3 Side Panel extension**.

It is written as a step-by-step blueprint so another LLM or developer can replicate the exact architecture for a similar project without hitting common Firebase + MV3 pitfalls.

---

## 1. Architecture Overview

| Capability | Firebase Service | Web App Behavior | MV3 Extension Behavior |
| --- | --- | --- | --- |
| Hosting | Firebase Hosting (`dist/`) | Serves SPA at `https://<PROJECT_ID>.web.app` | Hosts the OAuth bridge (`/?extensionAuth=1`) |
| Sign-In | Firebase Auth (Google) | Direct `signInWithPopup` | Hosted OAuth Bridge -> `signInWithCredential` |
| Persistence | Cloud Firestore | Private doc `users/{uid}/private/<stateDoc>` | Same private doc; live cross-device sync via `onSnapshot` |
| Bot Protection | Firebase App Check (reCAPTCHA Enterprise) | Enabled automatically when site key is set | **Explicitly skipped** (reCAPTCHA cannot run on `chrome-extension://`) |
| AI Vision / LLM | Firebase AI Logic (`GoogleAIBackend`) | Calls Gemini directly via Firebase SDK | Same SDK (or user-provided API key fallback) |
| Local Fallback | `localStorage` | Works offline & unauthenticated; merges on sign-in | Works offline & unauthenticated; merges on sign-in |

### Project File Map (Reference Implementation)

- `firebase.json` — Hosting rewrites, immutable cache headers, and Firestore rules path
- `.firebaserc` — Default Firebase project alias
- `firestore.rules` — Per-user read/write isolation (`request.auth.uid == userId`)
- `.env.example` / `.env.local` — Vite environment variables (`.env.local` is gitignored)
- `src/firebase/firebaseClient.ts` — Lazy app/auth/db/AI initialization, App Check, Google Sign-In, OAuth scope requests
- `src/firebase/extensionAuth.ts` — Extension-side popup/tab orchestration and message listener for Google sign-in
- `src/components/ExtensionAuthBridge.tsx` — Hosted page rendered at `/?extensionAuth=1` to run Google OAuth on an authorized origin
- `src/firebase/cloudSync.ts` — Firestore read/write/realtime subscription, `undefined` sanitizer, and idempotent local+cloud merge
- `src/firebase/firebaseVision.ts` — Firebase AI Logic (`getAI` + `GoogleAIBackend`) multimodal wrapper
- `extension/manifest.json` — MV3 manifest with `externally_connectable` allowlisting the Firebase Hosting origins
- `extension/background.js` — Side Panel behavior + `onMessageExternal` relay from the hosted auth bridge
- `vite.extension.config.ts` — Separate Vite build (`base: './'`) that copies extension assets into `dist-extension/`
- `.github/workflows/deploy-firebase.yml` — Automated test, lint, build, and Firebase Hosting deployment

---

## 2. Firebase Console & CLI Setup

### Step 2.1 — Install Dependencies

```bash
npm install firebase
npm install -D firebase-tools # or invoke via `npx firebase-tools`
```

This project uses the modular Firebase v13+ Web SDK (`firebase/app`, `firebase/auth`, `firebase/firestore`, `firebase/app-check`, `firebase/ai`).

### Step 2.2 — Create & Register the Firebase Project

1. In the [Firebase Console](https://console.firebase.google.com/), create a project (note your `<PROJECT_ID>`).
2. Add a **Web App** (`</>`) to obtain the 6 client config values (`apiKey`, `authDomain`, `projectId`, `storageBucket`, `messagingSenderId`, `appId`).
3. Enable the required Firebase products:
   - **Authentication -> Sign-in method -> Google**: Enable Google Sign-In and set a support email.
   - **Authentication -> Settings -> Authorized domains**: Confirm `<PROJECT_ID>.web.app`, `<PROJECT_ID>.firebaseapp.com`, and `localhost` are listed.
   - **Firestore Database**: Create a database in **Production mode** (rules are deployed via `firestore.rules`).
   - **Hosting**: Enable Firebase Hosting.
   - *(Optional, for AI Logic)* **AI Logic**: Enable the **Gemini Developer API (`GoogleAIBackend`)** in the Firebase Console.
   - *(Optional, recommended for AI Logic)* **App Check**: Register your web app with **reCAPTCHA Enterprise** (Google Cloud) and copy the public site key.
   - *(Optional, for extra Google APIs like Sheets/Drive)* In Google Cloud Console -> **APIs & Services**, enable the Google Sheets API and Google Drive API, and add the needed scopes (`spreadsheets`, `drive.metadata.readonly`) to your OAuth consent screen.

### Step 2.3 — Local CLI Login & Project Config

```bash
npx firebase-tools login
```

Create `.firebaserc`:

```json
{
  "projects": {
    "default": "<YOUR_PROJECT_ID>"
  }
}
```

Create `firebase.json`:

```json
{
  "firestore": {
    "rules": "firestore.rules"
  },
  "hosting": {
    "public": "dist",
    "ignore": ["firebase.json", "**/.*", "**/node_modules/**"],
    "headers": [
      {
        "source": "/images/**",
        "headers": [
          { "key": "Cache-Control", "value": "public, max-age=31536000, immutable" }
        ]
      },
      {
        "source": "/assets/**",
        "headers": [
          { "key": "Cache-Control", "value": "public, max-age=31536000, immutable" }
        ]
      }
    ],
    "rewrites": [
      {
        "source": "**",
        "destination": "/index.html"
      }
    ]
  }
}
```

Create `firestore.rules` (strict per-user tenant isolation):

```text
rules_version = '2';

service cloud.firestore {
  match /databases/{database}/documents {
    match /users/{userId}/{document=**} {
      allow read, write: if request.auth != null && request.auth.uid == userId;
    }

    match /{document=**} {
      allow read, write: if false;
    }
  }
}
```

Deploy the Firestore rules right away:

```bash
npx firebase-tools deploy --only firestore:rules --project <YOUR_PROJECT_ID>
```

---

## 3. Environment Variables & Build-Time Baking

Create `.env.example` (committed) and `.env.local` (gitignored — verify `.gitignore` includes `.env.local`):

```dotenv
VITE_FIREBASE_API_KEY=<YOUR_API_KEY>
VITE_FIREBASE_AUTH_DOMAIN=<YOUR_PROJECT_ID>.firebaseapp.com
VITE_FIREBASE_PROJECT_ID=<YOUR_PROJECT_ID>
VITE_FIREBASE_STORAGE_BUCKET=<YOUR_PROJECT_ID>.firebasestorage.app
VITE_FIREBASE_MESSAGING_SENDER_ID=<YOUR_SENDER_ID>
VITE_FIREBASE_APP_ID=<YOUR_APP_ID>
# Optional: reCAPTCHA Enterprise site key for Firebase App Check
VITE_FIREBASE_RECAPTCHA_SITE_KEY=<YOUR_RECAPTCHA_SITE_KEY>
```

> **Important Vite Detail**: Vite statically inlines `import.meta.env.VITE_*` at build time.
>
> - Both `npm run build` (web app) and `npm run build:extension` (extension bundle) read `.env.local` during compilation.
> - If `.env.local` is missing during `build:extension`, the extension will build cleanly in local-only mode with Firebase sign-in hidden.
> - Firebase client config values are public identifiers (security is enforced by `firestore.rules`, authorized OAuth domains, and App Check), **but never commit `.env.local` or any Firebase service account JSON**.

---

## 4. Lazy, Crash-Safe Firebase Client (`src/firebase/firebaseClient.ts`)

Design the client so the app works gracefully in tests, local previews, and unconfigured forks without crashing when env vars are empty:

1. **Feature-flag detection**: `isFirebaseConfigured()` checks that the 4 required keys (`apiKey`, `authDomain`, `projectId`, `appId`) are non-empty. If not, return `null` from `getFirebaseApp()`, `getFirebaseAuth()`, `getFirebaseDb()`, and `getFirebaseVisionModel()`.
2. **Singleton initialization**: Reuse `getApps()[0]` if already initialized (prevents duplicate-app errors under Vite HMR or tests).
3. **App Check — Web Only**:
   ```ts
   if (
     !appCheckInitialized &&
     config.recaptchaSiteKey &&
     typeof window !== 'undefined' &&
     !isChromeExtension()
   ) {
     initializeAppCheck(cachedApp, {
       provider: new ReCaptchaEnterpriseProvider(config.recaptchaSiteKey),
       isTokenAutoRefreshEnabled: true,
     });
     appCheckInitialized = true;
   }
   ```
   **Why**: reCAPTCHA Enterprise injects external scripts and verifies hostnames, both of which fail under MV3's strict `chrome-extension://` Content Security Policy.
4. **Auth Persistence in MV3 Extensions**:
   Standard `getAuth(app)` includes popup/redirect resolvers that expect web origins. Inside a Chrome extension, initialize Auth explicitly with local persistence only:
   ```ts
   if (isChromeExtension()) {
     try {
       cachedAuth = initializeAuth(app, {
         persistence: [indexedDBLocalPersistence, browserLocalPersistence],
       });
     } catch {
       cachedAuth = getAuth(app);
     }
   } else {
     cachedAuth = getAuth(app);
   }
   ```

---

## 5. Solving Google Sign-In in Chrome / Brave MV3 Extensions

### Why Standard Firebase Auth Fails in MV3

Calling `signInWithPopup(auth, new GoogleAuthProvider())` directly from a Chrome MV3 extension (`chrome-extension://<id>/index.html`) fails with `"Sign-in was cancelled or unavailable"` or CSP errors because:

1. `chrome-extension://<id>` cannot be added as a standard web OAuth origin in Firebase Auth without extra setup, and unpacked extension IDs vary across machines.
2. MV3 forbids loading remote JavaScript (`https://apis.google.com/...`) inside extension pages.
3. `chrome.identity.getAuthToken` is Chrome-only (breaks in Brave, Edge, Arc, or unpacked extensions without a published Chrome Web Store key).

### The Solution: Authorized Hosted Auth Bridge

Because you already deploy the same React app to Firebase Hosting (`https://<PROJECT_ID>.web.app`), reuse that authorized origin as a lightweight OAuth bridge:

```text
[MV3 Extension Side Panel]
   │ 1. Generates random `nonce`
   │ 2. Opens popup (or chrome.tabs.create fallback):
   │    https://<PROJECT_ID>.web.app/?extensionAuth=1&nonce=<N>&extId=<ID>&extOrigin=chrome-extension://<ID>
   ▼
[Hosted Firebase App — ExtensionAuthBridge.tsx]
   │ 3. User clicks "Continue with Google" -> runs normal `signInWithPopup(auth, provider)`
   │ 4. Extracts `GoogleAuthProvider.credentialFromResult(result)` -> `{ idToken, accessToken }`
   │ 5. Delivers `{ type, nonce, idToken, accessToken }` via TWO redundant channels:
   │    • Primary: `window.opener.postMessage(payload, extOrigin)`
   │    • Backup:  `chrome.runtime.sendMessage(extId, payload)` (via `externally_connectable`)
   ▼
[extension/background.js] (backup relay only)
   │ Verifies `sender.origin` ∈ ALLOWED_AUTH_ORIGINS, relays to Side Panel via `chrome.runtime.sendMessage`
   ▼
[MV3 Extension Side Panel — firebaseClient.ts]
   │ 6. Verifies `event.origin` and matching `nonce`
   │ 7. Calls `signInWithCredential(auth, GoogleAuthProvider.credential(idToken, accessToken))`
   │ 8. Auth persists in IndexedDB/localStorage; Firestore `onSnapshot` syncs immediately!
```

### Required Wiring Across 5 Files

1. **`src/main.tsx`** — Route `?extensionAuth=1` to the bridge component before rendering the main app:
   ```tsx
   const isExtensionAuthBridge =
     typeof window !== 'undefined' &&
     new URLSearchParams(window.location.search).get('extensionAuth') === '1';

   createRoot(document.getElementById('root')!).render(
     <StrictMode>{isExtensionAuthBridge ? <ExtensionAuthBridge /> : <App />}</StrictMode>,
   );
   ```

2. **`extension/manifest.json`** — Allowlist your Firebase Hosting origins under `externally_connectable`:
   ```json
   "externally_connectable": {
     "matches": [
       "https://<YOUR_PROJECT_ID>.web.app/*",
       "https://<YOUR_PROJECT_ID>.firebaseapp.com/*"
     ]
   }
   ```

3. **`extension/background.js`** — Relay external auth messages from allowlisted origins to the Side Panel:
   ```js
   const ALLOWED_AUTH_ORIGINS = new Set([
     'https://<YOUR_PROJECT_ID>.web.app',
     'https://<YOUR_PROJECT_ID>.firebaseapp.com',
   ]);

   if (chrome.runtime?.onMessageExternal) {
     chrome.runtime.onMessageExternal.addListener((message, sender, sendResponse) => {
       if (
         sender?.origin &&
         ALLOWED_AUTH_ORIGINS.has(sender.origin) &&
         message?.type === 'FORAGER_EXTENSION_AUTH'
       ) {
         chrome.runtime.sendMessage(message).catch(() => {});
         sendResponse({ ok: true });
       }
     });
   }
   ```

4. **`src/firebase/extensionAuth.ts`** — Listen to **both** `window.addEventListener('message', ...)` (validating `event.origin` against `https://<projectId>.web.app` / `.firebaseapp.com`) and `chrome.runtime.onMessage`, validating the single-use `nonce`. Use `window.open(...)` with a fallback to `chrome.tabs.create({ url })` if the Side Panel blocks popups. When polling `popup.closed`, wait ~700ms before rejecting so an in-flight `postMessage` or runtime relay after `window.close()` isn't raced.

5. **`src/components/ExtensionAuthBridge.tsx`** — Important UX detail: trigger `signInWithPopup` from an explicit **"Continue with Google"** button click (not `useEffect` on mount), because browsers block popups that are not initiated by a direct user gesture.

### Requesting Extra Google OAuth Scopes (e.g., Sheets / Drive)

Pass `&scopes=sheets` and `&loginHint=<email>` to the same bridge URL. Inside `ExtensionAuthBridge`, add the scopes to `GoogleAuthProvider` (`provider.addScope(...)`), return `accessToken` alongside `idToken`, and cache the OAuth access token in memory for **50 minutes** (Google access tokens expire in 60 minutes). Clear the cached token on sign-out.

---

## 6. Offline-First Cloud Firestore Sync (`src/firebase/cloudSync.ts` & `src/App.tsx`)

### Data Model

Store all user state in a single private document per authenticated user:

```text
users/{uid}/private/foragerState
```

This keeps Firestore reads/writes minimal (1 read on sign-in, 1 debounced write per edit batch) and aligns cleanly with the per-user security rule in `firestore.rules`.

### Critical Implementation Rules

1. **Recursively strip `undefined` before writing**:
   Cloud Firestore throws an error if any nested object contains an explicit `undefined` property (common with optional TypeScript fields). Always pass the payload through `sanitizeForFirestore(state)` before `setDoc`:
   ```ts
   export function sanitizeForFirestore<T>(value: T): T {
     if (Array.isArray(value)) return value.map(sanitizeForFirestore) as unknown as T;
     if (value !== null && typeof value === 'object') {
       const cleaned: Record<string, unknown> = {};
       for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
         if (v !== undefined) cleaned[k] = sanitizeForFirestore(v);
       }
       return cleaned as T;
     }
     return value;
   }
   ```

2. **Idempotent Local + Cloud Merge on Sign-In**:
   When a user signs in on a device that already has local data in `localStorage`, load the cloud doc, merge with local state, apply locally, and save the merged state back.
   - **Pitfall to avoid**: Make every merge **idempotent** (`merge(A, A) === A`). Never add numeric counters together on merge (e.g., `local.count + cloud.count`), or every page reload will double counts! Instead, deduplicate by unique IDs (such as `orderIds` union) or pick the entry with the newer `updatedAt` timestamp.

3. **Preventing Real-Time Echo Loops (`onSnapshot` + Debounced Writes)**:
   - Use a `currentUserStateRef` kept up to date via `useEffect` so the sign-in loader reads fresh local state without re-triggering the auth effect on every edit.
   - In `subscribeCloudState`, ignore local optimistic echoes via `!snap.metadata.hasPendingWrites`.
   - Wrap remote state application in an `applyingRemoteRef.current = true` flag (cleared after ~50ms), and skip the debounced `saveCloudState` effect while `applyingRemoteRef.current` is true or `!cloudReady`.
   - Debounce `saveCloudState` by ~800ms using `setDoc(ref, payload, { merge: true })`. If the user is offline, swallow network errors silently—edits remain persisted in `localStorage`.

---

## 7. Firebase AI Logic — Gemini Vision (`src/firebase/firebaseVision.ts`)

If your project uses multimodal Gemini via Firebase AI Logic:

```ts
import { getAI, getGenerativeModel, GoogleAIBackend } from 'firebase/ai';

const ai = getAI(app, { backend: new GoogleAIBackend() });
const model = getGenerativeModel(ai, {
  model: '<GEMINI_MODEL_NAME>',
  generationConfig: {
    responseMimeType: 'application/json',
    temperature: 0.1,
  },
});
```

- Pass base64 images as `{ type: 'inlineData', inlineData: { mimeType, data } }` parts alongside a structured JSON prompt.
- Catch `401` / App Check errors and surface a clear message (e.g., prompting to configure App Check on the web host or fall back to a user-provided API key in extension mode, since App Check is skipped in extensions).

---

## 8. Dual Vite Build (Web App + MV3 Extension)

Configure `package.json` scripts:

```json
{
  "scripts": {
    "build": "tsc -b && vite build",
    "build:extension": "tsc -b && vite build --config vite.extension.config.ts",
    "deploy:firebase": "npm run build && npx firebase-tools deploy --only hosting,firestore:rules"
  }
}
```

In `vite.extension.config.ts`:
- Set `base: './'` so built JS/CSS/image paths resolve relatively inside `chrome-extension://<id>/`.
- Set `build.outDir: 'dist-extension'`.
- Add a small `closeBundle()` Vite plugin that copies `extension/manifest.json`, `extension/background.js`, any content scripts, and `extension/icons/` into `dist-extension/`.
- Package a distributable zip with:
  ```bash
  (cd dist-extension && rm -f ../my-chrome-extension.zip && zip -rq ../my-chrome-extension.zip .)
  ```
- **Static image path tip**: If seed data references `/images/foo.jpg`, normalize leading `/images/` to `./images/` at runtime so images load identically on both Firebase Hosting and `chrome-extension://`.

---

## 9. CI/CD Deployment via GitHub Actions

In `.github/workflows/deploy-firebase.yml`:
1. Run `npm ci`, `npm test`, and `npm run lint`.
2. Build `dist/` with the `VITE_FIREBASE_*` GitHub Actions secrets injected into `env:`.
3. Guard the deploy step by checking that `FIREBASE_SERVICE_ACCOUNT` and `VITE_FIREBASE_PROJECT_ID` secrets are set (so forks don't fail CI).
4. Deploy using `FirebaseExtended/action-hosting-deploy@v0` with `channelId: live`.

To create the `FIREBASE_SERVICE_ACCOUNT` secret from Firebase CLI:

```bash
npx firebase-tools init hosting:github
# or download a Service Account JSON with Firebase Hosting Admin role from GCP IAM
```

For manual CLI deploys from a workstation with `.env.local` present:

```bash
npm run build
npx firebase-tools deploy --only hosting,firestore:rules --project <YOUR_PROJECT_ID>
curl -sI https://<YOUR_PROJECT_ID>.web.app/ | head -n 5
```

---

## 10. Checklist & Gotchas for LLMs Replicating This Setup

- [ ] **Never call `signInWithPopup` directly inside a Chrome MV3 extension** — always route through the hosted `?extensionAuth=1` bridge and complete sign-in with `signInWithCredential`.
- [ ] **Never enable Firebase App Check (`ReCaptchaEnterpriseProvider`) inside `chrome-extension://`** — gate it behind `!isChromeExtension()`.
- [ ] **Always trigger `signInWithPopup` from a user click** inside `ExtensionAuthBridge.tsx` so popup blockers do not cancel it.
- [ ] **Match origins in 3 places**: `extension/manifest.json` (`externally_connectable`), `extension/background.js` (`ALLOWED_AUTH_ORIGINS`), and `src/firebase/extensionAuth.ts` (`getHostedAuthOrigin`).
- [ ] **Use `initializeAuth` with explicit persistence** (`indexedDBLocalPersistence`, `browserLocalPersistence`) in the extension environment.
- [ ] **Sanitize all `undefined` values** before writing to Firestore (`sanitizeForFirestore`).
- [ ] **Make `mergeLocalAndCloudState` strictly idempotent** — test `merge(x, x)` to guarantee reload/reconnect never doubles counts or duplicates records.
- [ ] **Guard against `onSnapshot` write loops** using `!snap.metadata.hasPendingWrites` + `applyingRemoteRef` + debounced `setDoc(..., { merge: true })`.
- [ ] **Rebuild BOTH `dist/` and `dist-extension/`** whenever `.env.local`, auth bridge code, or extension scripts change, and remind the user to reload the unpacked extension in `chrome://extensions` / `brave://extensions`.
- [ ] **Keep `.env.local` and `.firebase/` gitignored** and verify `git status` before pushing.
