export function isLoopbackHost(host: string): boolean {
  const value = host.trim().toLowerCase();
  if (!value) return false;

  const bracketed = /^\[([^\]]+)\]/.exec(value);

  let name: string;
  if (bracketed) {
    name = bracketed[1] ?? '';
  } else if (/^[^:]+$/.test(value)) {
    name = value;
  } else if (/^[^:]+:\d+$/.test(value)) {
    name = value.slice(0, value.lastIndexOf(':'));
  } else {
    name = value;
  }

  name = name.replace(/\.$/, '');

  return name === 'localhost' || name === '::1' || /^127\./.test(name);
}

function normalizedHost(value: string): string {
  return value.trim().toLowerCase().replace(/\.$/, '');
}

/**
 * The listener only accepts loopback hosts and the host of the public origin that
 * Tailscale (or DSH_MOBILE_PUBLIC_URL) resolved. Anything else is a misdirected request.
 */
export function isAllowedHost(host: string | undefined, publicOrigin?: string): boolean {
  const value = host ? normalizedHost(host) : '';
  if (!value) return false;
  if (isLoopbackHost(value)) return true;
  if (!publicOrigin) return false;

  try {
    const parsed = new URL(publicOrigin);
    const allowed = normalizedHost(parsed.host);
    const hostname = normalizedHost(parsed.hostname);
    if (value === allowed) return true;

    const defaultPort = parsed.protocol === 'https:' ? '443' : '80';
    if (parsed.port !== '' && parsed.port !== defaultPort) return false;
    return value === hostname || value.replace(/:(80|443)$/, '') === hostname;
  } catch {
    return false;
  }
}

/**
 * A browser WebSocket carries an Origin header. Accept it only when it matches the
 * request host or the public origin; a missing Origin is a non-browser client (the
 * test suite, scripts) and is allowed by the caller's host check.
 */
export function isAllowedWebSocketOrigin(
  origin: string | undefined,
  requestHost: string | undefined,
  publicOrigin?: string,
): boolean {
  if (!origin) return true;
  if (origin === 'null') return false;

  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    return false;
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;

  const source = normalizedHost(parsed.host);
  const target = requestHost ? normalizedHost(requestHost) : '';
  if (source === target) return true;

  if (!publicOrigin) return false;
  try {
    return source === normalizedHost(new URL(publicOrigin).host);
  } catch {
    return false;
  }
}

export function isValidOrigin(origin: string): boolean {
  try {
    const parsed = new URL(origin);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

export interface OriginInput {
  host?: string | undefined;
  forwardedProto?: string | undefined;
  fallbackPort: number;
  configured?: string | undefined;
}

export function publicOriginFor(input: OriginInput): string {
  const fallback = `http://127.0.0.1:${input.fallbackPort}`;

  const configured = input.configured?.trim().replace(/\/+$/, '');
  if (configured) return isValidOrigin(configured) ? configured : fallback;

  const host = input.host?.trim();
  if (!host) return fallback;

  if (/[\s/?#@\\]/.test(host)) return fallback;
  if ([...host].some((character) => character.charCodeAt(0) < 0x20)) return fallback;
  if (host.length > 255) return fallback;

  const forwarded = input.forwardedProto?.split(',')[0]?.trim().toLowerCase();
  const scheme =
    forwarded === 'https' || forwarded === 'http'
      ? forwarded
      : isLoopbackHost(host)
        ? 'http'
        : 'https';

  const candidate = `${scheme}://${host}`;
  return isValidOrigin(candidate) ? candidate : fallback;
}

export type NoticeSeverity = 'blocking' | 'warning';

export interface OriginNotice {
  severity: NoticeSeverity;
  message: string;
}

export function originNotice(origin: string): OriginNotice | undefined {
  if (!isValidOrigin(origin)) {
    return {
      severity: 'blocking',
      message: `The public address "${origin}" is not valid.`,
    };
  }

  const parsed = new URL(origin);

  if (isLoopbackHost(parsed.host)) {
    return {
      severity: 'blocking',
      message:
        `${parsed.host} only exists inside this PC: on a phone it points at the phone ` +
        'itself. Open this page through the tailnet address (tailscale serve) or ' +
        'set DSH_MOBILE_PUBLIC_URL.',
    };
  }

  if (parsed.protocol !== 'https:') {
    return {
      severity: 'warning',
      message:
        'This address is plain HTTP. The app will load, but the browser will not ' +
        'let you install it or use notifications: both need HTTPS, which the tailnet ' +
        'name provides.',
    };
  }

  return undefined;
}

export function noticeHeadline(notice: OriginNotice): string {
  return notice.severity === 'blocking'
    ? 'This QR will not work from a phone.'
    : 'It will work, but you will not be able to install it.';
}
