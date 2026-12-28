import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import {
  extractProposalReasonSource,
  type CrawlResultWithSource,
  type ProposalReasonSource,
  type RenderedDomInput,
  type SourceArtifact,
} from 'pal-crawl';
import { LoggerUtils } from '../../utils/logger.utils';

type Operation = 'pal' | 'pal-done' | 'detail' | 'likms-retry' | 'browser';
type Reason = string | null | undefined;

export interface ReasonObservation {
  id: string;
  operation: Operation;
  lookupId: string;
  observedAt: string;
  reason: Reason;
  sources: readonly SourceArtifact[];
  dom?: RenderedDomInput;
  // Chromium can decode or re-encode a response. Never claim wire fidelity.
  browserResponseBytes?: Buffer;
  provider?: SourceArtifact;
  section: ProposalReasonSource | null;
  status:
    | 'complete'
    | 'partial'
    | 'dom-only'
    | 'empty'
    | 'unconfirmed'
    | 'unrecognized'
    | 'extraction-error';
}

// No process-wide response cache. The caller owns any retained observations.
type Observer = (value: ReasonObservation) => void | Promise<void>;
const observers = new AsyncLocalStorage<{ observer?: Observer }>();
const logger = LoggerUtils.getContextLogger('ProposalReasonCapture');

export async function withReasonObserver<T>(
  observer: Observer,
  run: () => Promise<T>,
): Promise<T> {
  // Pooled sockets may outlive the call. Release the observer and its closure.
  const scope = { observer };
  try {
    return await observers.run(scope, run);
  } finally {
    scope.observer = undefined;
  }
}

function observe(
  operation: Operation,
  lookupId: string,
  reason: Reason,
  sources: SourceArtifact[],
  dom?: RenderedDomInput,
  browserResponseBytes?: Buffer,
): void {
  try {
    const providers = sources.filter((s) => s.providesProposalReason);
    const provider = providers.length === 1 ? providers[0] : undefined;
    // A missing provider may mean failed optional hydration. Only inspect a
    // lone NSM document for an explicitly empty section, never infer a provider.
    const single =
      sources.length === 1 && sources[0].source === 'nsm'
        ? sources[0]
        : undefined;
    const input = dom ?? provider ?? single;
    let section: ProposalReasonSource | null = null;
    let status: ReasonObservation['status'] = 'unconfirmed';
    try {
      if (input) section = extractProposalReasonSource(input);
      if (sources.some((s) => s.availability !== 'complete'))
        status = 'partial';
      else if (input && !section) status = 'unrecognized';
      else if (!reason && section?.text === '') status = 'empty';
      else if (dom) status = 'dom-only';
      else if (provider && section)
        status = section.rawHtml === null ? 'partial' : 'complete';
    } catch {
      status = 'extraction-error';
    }

    const observation: ReasonObservation = {
      id: randomUUID(),
      observedAt: new Date().toISOString(),
      operation,
      lookupId,
      reason,
      sources,
      dom,
      browserResponseBytes,
      provider,
      section,
      status,
    };
    const observer = observers.getStore()?.observer;
    if (observer) {
      void Promise.resolve(observer(observation)).catch(() =>
        logger.warn('Source observer rejected'),
      );
    }
    logger.debug(
      `Transient reason capture: ${operation} ${status} responses=${sources.length}`,
    );
  } catch {
    logger.warn('Transient reason capture failed');
  }
}

export async function captureHttpReason<
  T extends string | null | { proposalReason?: string | null },
>(
  operation: Exclude<Operation, 'browser'>,
  lookupId: string,
  request: Promise<CrawlResultWithSource<T>>,
): Promise<T> {
  // Keep request errors outside the optional extraction boundary.
  const { data, sources } = await request.catch((error: unknown) => {
    const message = error instanceof Error ? error.message : '';
    const category = /timeout|timed out/i.test(message)
      ? 'timeout'
      : /ECONN|ENOTFOUND|EAI_AGAIN/i.test(message)
        ? 'network'
        : 'request';
    logger.debug(`Reason capture: ${operation} required ${category} failed`);
    throw error;
  });
  const reason =
    typeof data === 'object' && data !== null
      ? data.proposalReason
      : (data as Reason);
  observe(operation, lookupId, reason, sources);
  return data;
}

export function captureBrowserReason(
  lookupId: string,
  dom: RenderedDomInput,
  reason: Reason,
  browserResponseBytes?: Buffer,
): void {
  observe('browser', lookupId, reason, [], dom, browserResponseBytes);
}
