/**
 * A GoGetSSL reseller login: the client-area username and the API password
 * generated under Reseller Modules > API settings (not the account password).
 * The upstream host is fixed, so these two values are the whole credential.
 */
export interface GoGetSslCredentials {
  username: string;
  apiPassword: string;
}

/** Caller-supplied arguments failed validation. Never reaches GoGetSSL. */
export class ArgumentError extends Error {}

/** Credentials are missing or malformed. Messages never contain the password. */
export class CredentialError extends Error {}

/** Any vendor error envelope, non-2xx, redirect, oversized, malformed, or unreachable upstream response. */
export class GoGetSslApiError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    readonly requestId?: string,
    /** The vendor rejected the auth_key itself (expired or revoked); one re-login is worth trying. */
    readonly authKeyRejected = false,
  ) {
    super(message);
  }
}
