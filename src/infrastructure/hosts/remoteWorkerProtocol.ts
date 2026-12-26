import { ProviderSnapshot } from '../../domain/usage';
import { decodeUsage } from './usageProtocol';

export type RemoteOperation = 'collect' | 'inspect-claude' | 'configure-claude';
export interface RemoteRequest {
  readonly version: 1;
  readonly id: string;
  readonly operation: RemoteOperation;
  readonly clientVersion: string;
  readonly expectedRevision?: string;
  readonly replaceStatusLine?: boolean;
  readonly bridgeSource?: string;
  readonly autoConfigureClaude?: boolean;
  readonly tools?: readonly ('codex' | 'claude-code')[];
  readonly restore?: boolean;
}

export type RemoteResult =
  | { readonly operation: 'collect'; readonly snapshots: readonly ProviderSnapshot[] }
  | { readonly operation: 'inspect-claude'; readonly linked?: boolean; readonly hasStatusLine: boolean; readonly revision: string }
  | { readonly operation: 'configure-claude'; readonly configured: boolean };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export function parseRemoteRequest(value: unknown): RemoteRequest {
  if (!isObject(value) || value.version !== 1 || typeof value.id !== 'string' || !UUID.test(value.id) ||
      !['collect', 'inspect-claude', 'configure-claude'].includes(String(value.operation)) ||
      typeof value.clientVersion !== 'string' || value.clientVersion.length > 64) {
    throw new Error('Invalid AgentMeter worker request.');
  }
  if (value.tools !== undefined && (value.operation !== 'collect' || !Array.isArray(value.tools) ||
      !value.tools.length || value.tools.length > 2 || value.tools.some(t => t !== 'claude-code' && t !== 'codex'))) {
    throw new Error('Invalid AgentMeter remote provider selection.');
  }
  if (value.restore !== undefined && (value.operation !== 'configure-claude' || typeof value.restore !== 'boolean')) {
    throw new Error('Invalid AgentMeter restore request.');
  }
  if (value.operation === 'configure-claude' &&
      (typeof value.expectedRevision !== 'string' || !/^[a-f0-9]{64}$/.test(value.expectedRevision) ||
       typeof value.replaceStatusLine !== 'boolean' || typeof value.bridgeSource !== 'string' ||
       (!value.restore && value.bridgeSource.length === 0) || value.bridgeSource.length > 128 * 1024)) {
    throw new Error('Invalid AgentMeter configuration request.');
  }
  if (value.autoConfigureClaude !== undefined &&
      (value.operation !== 'collect' || typeof value.autoConfigureClaude !== 'boolean' ||
       (value.autoConfigureClaude && (typeof value.bridgeSource !== 'string' ||
        value.bridgeSource.length === 0 || value.bridgeSource.length > 128 * 1024)))) {
    throw new Error('Invalid AgentMeter automatic configuration request.');
  }
  return value as unknown as RemoteRequest;
}

/** Reject responses from another invocation or operation before using any data. */
export function decodeRemoteResult(value: unknown, request: RemoteRequest): RemoteResult {
  if (!isObject(value) || value.version !== 1 || value.id !== request.id ||
      value.operation !== request.operation || value.ok !== true) {
    throw new Error('AgentMeter could not complete the remote request.');
  }
  switch (request.operation) {
    case 'collect': return { operation: 'collect', snapshots: decodeUsage(value.usage, 'workspace') };
    case 'inspect-claude':
      if (typeof value.hasStatusLine === 'boolean' && typeof value.revision === 'string' &&
          /^[a-f0-9]{64}$/.test(value.revision)) {
        return { operation: 'inspect-claude', ...(value.linked === true ? {linked: true} : {}), hasStatusLine: value.hasStatusLine, revision: value.revision };
      }
      break;
    case 'configure-claude':
      if (typeof value.configured === 'boolean') {
        return { operation: 'configure-claude', configured: value.configured };
      }
  }
  throw new Error('Invalid AgentMeter worker response.');
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
