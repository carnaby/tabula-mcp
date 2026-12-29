// WebAuthn in the browser without a dependency, like the server's auth pages (apps/server/src/auth/browser-script.ts).

function toBuffer(base64url: string): ArrayBuffer {
  const binary = atob(base64url.replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(binary, (c) => c.charCodeAt(0)).buffer;
}

function toBase64url(buffer: ArrayBuffer): string {
  let binary = '';
  for (const byte of new Uint8Array(buffer)) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/**
 * Asks for a passkey and returns its signature as JSON (AuthenticationResponseJSON). The server's options go to the
 * browser as they are, only decoded, so it offers every way to confirm: this device, a security key, a phone by QR code.
 * An abort of `signal` closes the passkey window.
 */
export async function signWithPasskey(options: PublicKeyCredentialRequestOptionsJSON, signal: AbortSignal): Promise<object> {
  if (!window.PublicKeyCredential) throw new Error('This browser does not support passkeys.');
  const publicKey = {
    ...options,
    challenge: toBuffer(options.challenge),
    ...(options.allowCredentials && { allowCredentials: options.allowCredentials.map((c) => ({ ...c, id: toBuffer(c.id) })) }),
  } as PublicKeyCredentialRequestOptions;
  const credential = (await navigator.credentials.get({ publicKey, signal })) as PublicKeyCredential | null;
  if (!credential) throw new Error('The browser returned no passkey. Try again.');
  const assertion = credential.response as AuthenticatorAssertionResponse;
  return {
    id: credential.id,
    rawId: toBase64url(credential.rawId),
    type: credential.type,
    clientExtensionResults: credential.getClientExtensionResults(),
    authenticatorAttachment: credential.authenticatorAttachment ?? undefined,
    response: {
      clientDataJSON: toBase64url(assertion.clientDataJSON),
      authenticatorData: toBase64url(assertion.authenticatorData),
      signature: toBase64url(assertion.signature),
      userHandle: assertion.userHandle ? toBase64url(assertion.userHandle) : undefined,
    },
  };
}

/** The person closed the passkey window or let it time out. */
export const isPasskeyCancelled = (e: unknown): boolean =>
  e instanceof DOMException && (e.name === 'NotAllowedError' || e.name === 'AbortError');
