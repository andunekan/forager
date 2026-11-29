import { getAI, getGenerativeModel, GoogleAIBackend } from 'firebase/ai';
import { getApps, initializeApp, type FirebaseApp } from 'firebase/app';
import { initializeAppCheck, ReCaptchaEnterpriseProvider } from 'firebase/app-check';
import {
  browserLocalPersistence,
  getAuth,
  GoogleAuthProvider,
  indexedDBLocalPersistence,
  initializeAuth,
  onAuthStateChanged,
  signInWithCredential,
  signInWithPopup,
  signOut,
  type Auth,
  type User,
} from 'firebase/auth';
import { getFirestore, type Firestore } from 'firebase/firestore';
import { isChromeExtension } from '../extension/chromeBridge';
import { requestExtensionAuthViaHostedPopup } from './extensionAuth';

export interface FirebaseUserSummary {
  uid: string;
  displayName: string | null;
  email: string | null;
  photoURL: string | null;
}

interface FirebaseEnvConfig {
  apiKey: string;
  authDomain: string;
  projectId: string;
  storageBucket?: string;
  messagingSenderId?: string;
  appId: string;
  recaptchaSiteKey?: string;
}

function readFirebaseEnv(): FirebaseEnvConfig | null {
  const env = import.meta.env;
  const apiKey = (env.VITE_FIREBASE_API_KEY as string | undefined)?.trim();
  const authDomain = (env.VITE_FIREBASE_AUTH_DOMAIN as string | undefined)?.trim();
  const projectId = (env.VITE_FIREBASE_PROJECT_ID as string | undefined)?.trim();
  const appId = (env.VITE_FIREBASE_APP_ID as string | undefined)?.trim();

  if (!apiKey || !authDomain || !projectId || !appId) {
    return null;
  }

  return {
    apiKey,
    authDomain,
    projectId,
    storageBucket: (env.VITE_FIREBASE_STORAGE_BUCKET as string | undefined)?.trim() || undefined,
    messagingSenderId:
      (env.VITE_FIREBASE_MESSAGING_SENDER_ID as string | undefined)?.trim() || undefined,
    appId,
    recaptchaSiteKey:
      (env.VITE_FIREBASE_RECAPTCHA_SITE_KEY as string | undefined)?.trim() || undefined,
  };
}

let cachedApp: FirebaseApp | null = null;
let cachedAuth: Auth | null = null;
let appCheckInitialized = false;

export function isFirebaseConfigured(): boolean {
  return readFirebaseEnv() !== null;
}

export function isFirebaseAppCheckConfigured(): boolean {
  if (isChromeExtension()) return false;
  return Boolean(readFirebaseEnv()?.recaptchaSiteKey);
}

export function getFirebaseApp(): FirebaseApp | null {
  if (cachedApp) return cachedApp;
  const config = readFirebaseEnv();
  if (!config) return null;

  const existing = getApps();
  cachedApp =
    existing.length > 0
      ? existing[0]
      : initializeApp({
          apiKey: config.apiKey,
          authDomain: config.authDomain,
          projectId: config.projectId,
          storageBucket: config.storageBucket,
          messagingSenderId: config.messagingSenderId,
          appId: config.appId,
        });

  if (
    !appCheckInitialized &&
    config.recaptchaSiteKey &&
    typeof window !== 'undefined' &&
    !isChromeExtension()
  ) {
    try {
      initializeAppCheck(cachedApp, {
        provider: new ReCaptchaEnterpriseProvider(config.recaptchaSiteKey),
        isTokenAutoRefreshEnabled: true,
      });
      appCheckInitialized = true;
    } catch {
      // Ignore App Check init errors in test/restricted environments
    }
  }

  return cachedApp;
}

export function getFirebaseAuth(): Auth | null {
  if (cachedAuth) return cachedAuth;
  const app = getFirebaseApp();
  if (!app) return null;

  if (isChromeExtension()) {
    try {
      cachedAuth = initializeAuth(app, {
        persistence: [indexedDBLocalPersistence, browserLocalPersistence],
      });
      return cachedAuth;
    } catch {
      cachedAuth = getAuth(app);
      return cachedAuth;
    }
  }

  cachedAuth = getAuth(app);
  return cachedAuth;
}

export function getFirebaseDb(): Firestore | null {
  const app = getFirebaseApp();
  return app ? getFirestore(app) : null;
}

export const GEMINI_VISION_MODEL = 'gemini-4-hydrogen';

export function getFirebaseVisionModel() {
  const app = getFirebaseApp();
  if (!app) return null;
  const ai = getAI(app, { backend: new GoogleAIBackend() });
  return getGenerativeModel(ai, {
    model: GEMINI_VISION_MODEL,
    generationConfig: {
      responseMimeType: 'application/json',
      temperature: 0.1,
    },
  });
}

function toUserSummary(user: User | null): FirebaseUserSummary | null {
  if (!user) return null;
  return {
    uid: user.uid,
    displayName: user.displayName,
    email: user.email,
    photoURL: user.photoURL,
  };
}

export function subscribeToAuth(
  onChange: (user: FirebaseUserSummary | null) => void,
): () => void {
  const auth = getFirebaseAuth();
  if (!auth) {
    onChange(null);
    return () => {};
  }
  return onAuthStateChanged(auth, (user) => {
    onChange(toUserSummary(user));
  });
}

let cachedSheetsToken: { token: string; expiresAt: number } | null = null;

export function clearGoogleSheetsAccessToken(): void {
  cachedSheetsToken = null;
}

export async function requestGoogleSheetsAccessToken(forceRefresh = false): Promise<string> {
  if (!forceRefresh && cachedSheetsToken && Date.now() < cachedSheetsToken.expiresAt) {
    return cachedSheetsToken.token;
  }

  const auth = getFirebaseAuth();
  const config = readFirebaseEnv();
  if (!auth || !config) {
    throw new Error('Firebase Google sign-in is not configured yet.');
  }

  let accessToken: string | null = null;

  if (isChromeExtension()) {
    const payload = await requestExtensionAuthViaHostedPopup({
      projectId: config.projectId,
      includeSheetsScopes: true,
      loginHint: auth.currentUser?.email ?? undefined,
    });
    if (payload.idToken || payload.accessToken) {
      const cred = GoogleAuthProvider.credential(payload.idToken, payload.accessToken);
      await signInWithCredential(auth, cred);
    }
    accessToken = payload.accessToken;
  } else {
    const provider = new GoogleAuthProvider();
    provider.addScope('https://www.googleapis.com/auth/spreadsheets');
    provider.addScope('https://www.googleapis.com/auth/drive.metadata.readonly');
    if (auth.currentUser?.email) {
      provider.setCustomParameters({ login_hint: auth.currentUser.email });
    }

    const result = await signInWithPopup(auth, provider);
    const credential = GoogleAuthProvider.credentialFromResult(result);
    accessToken = credential?.accessToken ?? null;
  }

  if (!accessToken) {
    throw new Error('Google did not return a Sheets access token — please try signing in again.');
  }

  // Google OAuth access tokens typically live 60 minutes; cache safely for 50 minutes
  cachedSheetsToken = {
    token: accessToken,
    expiresAt: Date.now() + 50 * 60 * 1000,
  };
  return accessToken;
}

export async function signInWithGoogle(): Promise<FirebaseUserSummary | null> {
  const auth = getFirebaseAuth();
  const config = readFirebaseEnv();
  if (!auth || !config) {
    throw new Error('Firebase is not configured yet.');
  }

  if (isChromeExtension()) {
    const payload = await requestExtensionAuthViaHostedPopup({
      projectId: config.projectId,
    });
    const credential = GoogleAuthProvider.credential(payload.idToken, payload.accessToken);
    const result = await signInWithCredential(auth, credential);
    return toUserSummary(result.user);
  }

  const provider = new GoogleAuthProvider();
  const result = await signInWithPopup(auth, provider);
  return toUserSummary(result.user);
}

export async function signOutUser(): Promise<void> {
  clearGoogleSheetsAccessToken();
  const auth = getFirebaseAuth();
  if (!auth) return;
  await signOut(auth);
}
