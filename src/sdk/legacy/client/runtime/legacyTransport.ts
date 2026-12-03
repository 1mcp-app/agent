import type { SDKOAuthClientProvider } from '@src/auth/sdkOAuthClientProvider.js';
import type { BackendSleep } from '@src/core/server/backendSleep.js';
import type { Transport } from '@src/sdk/legacy/shared/transport.js';

export type OutboundProtocolVersion = 'auto' | 'legacy' | '2026-07-28';

export interface RecreateTransportOptions {
  readonly preserveSessionId?: boolean;
}

export interface AuthProviderTransport extends Transport {
  /** Observed child process identity for runtime-owned stdio backends. */
  readonly pid?: number | null;
  /** 1MCP-owned outbound mode; absent transports retain legacy compatibility. */
  outboundProtocolVersion?: OutboundProtocolVersion;
  /** Captured from the SDK transport negotiation callback, never inferred from schema keywords. */
  negotiatedProtocolRevision?: string;
  /** Rebuilds from the configured backend rather than copying live transport state. */
  recreate?: (options?: RecreateTransportOptions) => AuthProviderTransport;
  connectionTimeout?: number;
  requestTimeout?: number;
  timeout?: number;
  tags?: string[];
  oauthProvider?: SDKOAuthClientProvider;
  startAuthorization?: () => Promise<void>;
  backendSleepTracker?: BackendSleep;
  backendSleep?: {
    readonly idleTimeoutMs?: number;
    readonly recreate: () => AuthProviderTransport;
    readonly release: () => Promise<void>;
    readonly ownershipBlocker: () => string | undefined;
  };
  stdioSupervision?: {
    readonly policy: {
      readonly restartOnExit: true;
      readonly maxRestarts?: number;
      readonly restartDelay?: number;
    };
    readonly recreate: () => AuthProviderTransport;
    readonly getLastExit: () => {
      code: number | null;
      signal: string | null;
      pid: number | null;
      at: Date;
    } | null;
  };
}

export function createTransportRegistry(): Record<string, AuthProviderTransport> {
  return Object.create(null) as Record<string, AuthProviderTransport>;
}
