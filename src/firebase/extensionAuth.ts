export const EXTENSION_AUTH_MESSAGE_TYPE = 'FORAGER_EXTENSION_AUTH';

export interface ExtensionAuthCredentialPayload {
  idToken: string | null;
  accessToken: string | null;
}

export interface ExtensionAuthUrlOptions {
  projectId: string;
  nonce: string;
  extId?: string;
  extOrigin?: string;
  includeSheetsScopes?: boolean;
  loginHint?: string;
}

interface ExtensionAuthMessage {
  type?: string;
  nonce?: string;
  idToken?: string | null;
  accessToken?: string | null;
  error?: string;
}

interface ChromeRuntimeLike {
  id?: string;
  onMessage?: {
    addListener: (fn: (message: unknown) => void) => void;
    removeListener: (fn: (message: unknown) => void) => void;
  };
}

interface ChromeGlobalLike {
  runtime?: ChromeRuntimeLike;
  tabs?: {
    create?: (props: { url: string }) => void;
  };
}

export function getHostedAuthOrigin(projectId: string): string {
  return `https://${projectId}.web.app`;
}

export function buildExtensionAuthUrl(options: ExtensionAuthUrlOptions): string {
  const url = new URL('/', getHostedAuthOrigin(options.projectId));
  url.searchParams.set('extensionAuth', '1');
  url.searchParams.set('nonce', options.nonce);
  if (options.extId) {
    url.searchParams.set('extId', options.extId);
  }
  if (options.extOrigin) {
    url.searchParams.set('extOrigin', options.extOrigin);
  }
  if (options.includeSheetsScopes) {
    url.searchParams.set('scopes', 'sheets');
  }
  if (options.loginHint) {
    url.searchParams.set('loginHint', options.loginHint);
  }
  return url.toString();
}

function generateNonce(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `nonce_${Date.now()}_${Math.random().toString(36).slice(2, 12)}`;
}

/**
 * Completes Google OAuth via the authorized Firebase Hosting origin
 * (`https://<projectId>.web.app/?extensionAuth=1`) and returns the resulting
 * Google credential so the MV3 extension can sign in with `signInWithCredential`
 * without violating MV3 CSP or requiring Chrome-only `chrome.identity` sync.
 */
export function requestExtensionAuthViaHostedPopup(options: {
  projectId: string;
  includeSheetsScopes?: boolean;
  loginHint?: string;
  nonce?: string;
  timeoutMs?: number;
}): Promise<ExtensionAuthCredentialPayload> {
  const hostedOrigin = getHostedAuthOrigin(options.projectId);
  const altOrigin = `https://${options.projectId}.firebaseapp.com`;
  const nonce = options.nonce ?? generateNonce();
  const chromeGlobal = (globalThis as { chrome?: ChromeGlobalLike }).chrome;
  const extId = chromeGlobal?.runtime?.id;
  const extOrigin =
    typeof window !== 'undefined' && window.location?.origin?.startsWith('chrome-extension://')
      ? window.location.origin
      : undefined;

  const authUrl = buildExtensionAuthUrl({
    projectId: options.projectId,
    nonce,
    extId,
    extOrigin,
    includeSheetsScopes: options.includeSheetsScopes,
    loginHint: options.loginHint,
  });

  return new Promise<ExtensionAuthCredentialPayload>((resolve, reject) => {
    let settled = false;
    let popup: Window | null = null;

    const cleanup = () => {
      window.removeEventListener('message', onWindowMessage);
      chromeGlobal?.runtime?.onMessage?.removeListener(onChromeMessage);
      window.clearInterval(pollTimer);
      window.clearTimeout(timeoutTimer);
    };

    const finishSuccess = (payload: ExtensionAuthCredentialPayload) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(payload);
    };

    const finishError = (message: string) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error(message));
    };

    const handleMessagePayload = (data: unknown) => {
      if (!data || typeof data !== 'object') return;
      const msg = data as ExtensionAuthMessage;
      if (msg.type !== EXTENSION_AUTH_MESSAGE_TYPE || msg.nonce !== nonce) return;
      if (msg.error) {
        finishError(msg.error);
        return;
      }
      if (!msg.idToken && !msg.accessToken) {
        finishError('Google sign-in did not return a credential.');
        return;
      }
      finishSuccess({
        idToken: msg.idToken ?? null,
        accessToken: msg.accessToken ?? null,
      });
    };

    const onWindowMessage = (event: MessageEvent) => {
      if (event.origin !== hostedOrigin && event.origin !== altOrigin) return;
      handleMessagePayload(event.data);
    };

    const onChromeMessage = (message: unknown) => {
      handleMessagePayload(message);
    };

    window.addEventListener('message', onWindowMessage);
    chromeGlobal?.runtime?.onMessage?.addListener(onChromeMessage);

    // Open a clean centered popup; if Side Panel blocks window.open, open a tab via chrome.tabs
    const width = 460;
    const height = 600;
    const left = Math.max(0, Math.round((window.screen?.width ?? 1200) / 2 - width / 2));
    const top = Math.max(0, Math.round((window.screen?.height ?? 800) / 2 - height / 2));
    popup = window.open(
      authUrl,
      'forager_extension_auth',
      `width=${width},height=${height},left=${left},top=${top},popup=yes`,
    );

    if (!popup && chromeGlobal?.tabs?.create) {
      chromeGlobal.tabs.create({ url: authUrl });
    } else if (!popup) {
      finishError('Sign-in popup was blocked — allow popups for Forager and try again.');
      return;
    }

    const pollTimer = window.setInterval(() => {
      if (popup && popup.closed && !settled) {
        // Give a brief grace window for postMessage / runtime relay to arrive after window.close()
        window.setTimeout(() => {
          if (!settled) {
            finishError('Sign-in window was closed before finishing.');
          }
        }, 700);
      }
    }, 500);

    const timeoutTimer = window.setTimeout(() => {
      finishError('Sign-in timed out — please try again.');
    }, options.timeoutMs ?? 180_000);
  });
}
