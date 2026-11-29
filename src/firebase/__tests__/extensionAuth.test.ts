import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildExtensionAuthUrl,
  getHostedAuthOrigin,
  requestExtensionAuthViaHostedPopup,
} from '../extensionAuth';

describe('extensionAuth', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('builds the hosted Firebase auth bridge URL with nonce, extension metadata, and optional scopes', () => {
    expect(getHostedAuthOrigin('forager-f0fbc')).toBe('https://forager-f0fbc.web.app');

    const url = buildExtensionAuthUrl({
      projectId: 'forager-f0fbc',
      nonce: 'nonce-123',
      extId: 'abcdef123456',
      extOrigin: 'chrome-extension://abcdef123456',
      includeSheetsScopes: true,
      loginHint: 'cook@example.com',
    });

    const parsed = new URL(url);
    expect(parsed.origin).toBe('https://forager-f0fbc.web.app');
    expect(parsed.searchParams.get('extensionAuth')).toBe('1');
    expect(parsed.searchParams.get('nonce')).toBe('nonce-123');
    expect(parsed.searchParams.get('extId')).toBe('abcdef123456');
    expect(parsed.searchParams.get('extOrigin')).toBe('chrome-extension://abcdef123456');
    expect(parsed.searchParams.get('scopes')).toBe('sheets');
    expect(parsed.searchParams.get('loginHint')).toBe('cook@example.com');
  });

  it('accepts verified postMessage credentials from the hosted Firebase origin and ignores untrusted origins or wrong nonces', async () => {
    const fakePopup = { closed: false, close: vi.fn() } as unknown as Window;
    const openSpy = vi.spyOn(window, 'open').mockReturnValue(fakePopup);

    const promise = requestExtensionAuthViaHostedPopup({
      projectId: 'forager-f0fbc',
      nonce: 'test-nonce-xyz',
    });

    expect(openSpy).toHaveBeenCalledTimes(1);

    // Untrusted origin should be ignored
    window.dispatchEvent(
      new MessageEvent('message', {
        origin: 'https://evil.example.com',
        data: {
          type: 'FORAGER_EXTENSION_AUTH',
          nonce: 'test-nonce-xyz',
          idToken: 'bad-token',
          accessToken: 'bad-access',
        },
      }),
    );

    // Wrong nonce from trusted origin should be ignored
    window.dispatchEvent(
      new MessageEvent('message', {
        origin: 'https://forager-f0fbc.web.app',
        data: {
          type: 'FORAGER_EXTENSION_AUTH',
          nonce: 'wrong-nonce',
          idToken: 'wrong-token',
          accessToken: 'wrong-access',
        },
      }),
    );

    // Valid origin + matching nonce resolves cleanly
    window.dispatchEvent(
      new MessageEvent('message', {
        origin: 'https://forager-f0fbc.web.app',
        data: {
          type: 'FORAGER_EXTENSION_AUTH',
          nonce: 'test-nonce-xyz',
          idToken: 'valid-id-token',
          accessToken: 'valid-access-token',
        },
      }),
    );

    const result = await promise;
    expect(result).toEqual({
      idToken: 'valid-id-token',
      accessToken: 'valid-access-token',
    });
  });

  it('also resolves credentials relayed through chrome.runtime.onMessage when window.opener is isolated in Side Panel', async () => {
    let registeredListener: ((msg: unknown) => void) | null = null;
    const fakeChrome = {
      runtime: {
        id: 'ext-sidepanel-id',
        onMessage: {
          addListener: vi.fn((fn: (msg: unknown) => void) => {
            registeredListener = fn;
          }),
          removeListener: vi.fn(),
        },
      },
      tabs: {
        create: vi.fn(),
      },
    };
    vi.stubGlobal('chrome', fakeChrome);
    vi.spyOn(window, 'open').mockReturnValue(null);

    const promise = requestExtensionAuthViaHostedPopup({
      projectId: 'forager-f0fbc',
      nonce: 'sidepanel-nonce',
    });

    expect(fakeChrome.tabs.create).toHaveBeenCalledTimes(1);
    expect(registeredListener).not.toBeNull();

    registeredListener!({
      type: 'FORAGER_EXTENSION_AUTH',
      nonce: 'sidepanel-nonce',
      idToken: 'sp-id-token',
      accessToken: 'sp-access-token',
    });

    const result = await promise;
    expect(result).toEqual({
      idToken: 'sp-id-token',
      accessToken: 'sp-access-token',
    });
    expect(fakeChrome.runtime.onMessage.removeListener).toHaveBeenCalledTimes(1);

    vi.unstubAllGlobals();
  });
});
