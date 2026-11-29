import { useState } from 'react';
import { GoogleAuthProvider, signInWithPopup } from 'firebase/auth';
import { CheckCircle2, Leaf, LogIn } from 'lucide-react';
import { EXTENSION_AUTH_MESSAGE_TYPE } from '../firebase/extensionAuth';
import { getFirebaseAuth } from '../firebase/firebaseClient';

interface ChromeExternalRuntime {
  runtime?: {
    sendMessage?: (
      extensionId: string,
      message: unknown,
      callback?: (response: unknown) => void,
    ) => void;
  };
}

export function ExtensionAuthBridge() {
  const params = new URLSearchParams(window.location.search);
  const nonce = params.get('nonce') || '';
  const extId = params.get('extId') || '';
  const extOrigin = params.get('extOrigin') || '';
  const includeSheets = params.get('scopes') === 'sheets';
  const loginHint = params.get('loginHint') || '';

  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const deliverToExtension = (payload: {
    type: string;
    nonce: string;
    idToken: string | null;
    accessToken: string | null;
  }) => {
    // 1. Primary path: postMessage directly back to window.opener (extension tab or Side Panel)
    if (window.opener && !window.opener.closed) {
      const targetOrigin = extOrigin.startsWith('chrome-extension://') ? extOrigin : '*';
      try {
        window.opener.postMessage(payload, targetOrigin);
      } catch {
        // Fallback below via externally_connectable
      }
    }

    // 2. Backup path: externally_connectable message directly to the extension background worker
    const chromeObj = (window as unknown as { chrome?: ChromeExternalRuntime }).chrome;
    if (extId && chromeObj?.runtime?.sendMessage) {
      try {
        chromeObj.runtime.sendMessage(extId, payload, () => {
          // Ignore runtime.lastError if opener already handled it
        });
      } catch {
        // Ignore if not available
      }
    }
  };

  const handleContinueWithGoogle = async () => {
    setBusy(true);
    setError(null);
    try {
      const auth = getFirebaseAuth();
      if (!auth) {
        throw new Error('Firebase Auth is not configured on this host.');
      }

      const provider = new GoogleAuthProvider();
      if (includeSheets) {
        provider.addScope('https://www.googleapis.com/auth/spreadsheets');
        provider.addScope('https://www.googleapis.com/auth/drive.metadata.readonly');
      }
      if (loginHint) {
        provider.setCustomParameters({ login_hint: loginHint });
      }

      const result = await signInWithPopup(auth, provider);
      const credential = GoogleAuthProvider.credentialFromResult(result);
      const idToken = credential?.idToken ?? null;
      const accessToken = credential?.accessToken ?? null;

      if (!idToken && !accessToken) {
        throw new Error('Google sign-in did not return a credential.');
      }

      deliverToExtension({
        type: EXTENSION_AUTH_MESSAGE_TYPE,
        nonce,
        idToken,
        accessToken,
      });

      setDone(true);
      window.setTimeout(() => {
        window.close();
      }, 650);
    } catch (err) {
      const msg =
        err instanceof Error ? err.message : 'Google sign-in was cancelled or blocked.';
      setError(msg);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      style={{
        minHeight: '100vh',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: '1.5rem',
        background: 'var(--bg-canvas)',
      }}
    >
      <div
        className="aisle-card"
        style={{
          width: '100%',
          maxWidth: '380px',
          padding: '1.75rem',
          display: 'flex',
          flexDirection: 'column',
          gap: '1rem',
          textAlign: 'center',
        }}
      >
        <div
          style={{
            display: 'inline-flex',
            alignItems: 'center',
            justifyContent: 'center',
            gap: '0.45rem',
            margin: '0 auto',
          }}
        >
          <span className="brand-mark">
            <Leaf size={16} />
          </span>
          <span className="brand-name">Forager</span>
        </div>

        {done ? (
          <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '0.5rem' }}>
            <CheckCircle2 size={28} color="var(--sage-ink)" />
            <h1 style={{ fontFamily: 'var(--font-serif)', fontSize: '1.25rem', margin: 0 }}>
              Signed in!
            </h1>
            <p style={{ margin: 0, fontSize: '0.86rem', color: 'var(--ink-secondary)' }}>
              Returning to the Forager extension — you can close this window if it stays open.
            </p>
          </div>
        ) : (
          <>
            <div>
              <h1 style={{ fontFamily: 'var(--font-serif)', fontSize: '1.3rem', margin: '0 0 0.35rem' }}>
                {includeSheets ? 'Connect Google Sheets' : 'Sign in to Forager Extension'}
              </h1>
              <p style={{ margin: 0, fontSize: '0.86rem', color: 'var(--ink-secondary)', lineHeight: 1.5 }}>
                {includeSheets
                  ? 'Grant Google Sheets access so the Forager extension can import and export your recipes.'
                  : 'Sign in with Google to sync your recipes, weekly plan, and grocery list privately.'}
              </p>
            </div>

            {error && (
              <p style={{ margin: 0, fontSize: '0.82rem', color: 'var(--blush-ink)' }}>{error}</p>
            )}

            <button
              type="button"
              className="btn btn-sage"
              style={{ justifyContent: 'center' }}
              disabled={busy}
              onClick={() => void handleContinueWithGoogle()}
            >
              <LogIn size={15} />
              {busy ? 'Opening Google…' : 'Continue with Google'}
            </button>
          </>
        )}
      </div>
    </div>
  );
}
