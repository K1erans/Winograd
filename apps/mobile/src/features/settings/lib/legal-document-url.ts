const REPOSITORY_BLOB_URL = "https://github.com/K1erans/Winograd/blob/main";

const PRIVACY_POLICY_URL = `${REPOSITORY_BLOB_URL}/docs/user/telemetry.md`;
const SECURITY_POLICY_URL = `${REPOSITORY_BLOB_URL}/SECURITY.md`;
const TERMS_OF_SERVICE_URL = `${REPOSITORY_BLOB_URL}/LICENSE`;
export const LEGAL_URL = TERMS_OF_SERVICE_URL;

const ALLOWED_LEGAL_DOCUMENT_URLS = [
  LEGAL_URL,
  PRIVACY_POLICY_URL,
  TERMS_OF_SERVICE_URL,
  SECURITY_POLICY_URL,
] as const;

function webDocumentIdentity(value: string): string | null {
  try {
    const url = new URL(value);

    if (url.protocol !== "https:" && url.protocol !== "http:") return null;

    const pathname = url.pathname.replace(/\/+$/, "") || "/";

    return `${url.origin}${pathname}`;
  } catch {
    return null;
  }
}

const ALLOWED_LEGAL_DOCUMENT_IDENTITIES = new Set(
  ALLOWED_LEGAL_DOCUMENT_URLS.flatMap((url) => {
    const identity = webDocumentIdentity(url);

    return identity === null ? [] : [identity];
  }),
);

export function isLegalDocumentUrl(value: string): boolean {
  const identity = webDocumentIdentity(value);

  return identity !== null && ALLOWED_LEGAL_DOCUMENT_IDENTITIES.has(identity);
}
