import {
  reasonWriteVersion,
  canonicalizeProposalReason,
  sameProposalReason,
} from '../../utils/proposal-reason.utils';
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
const observers = new AsyncLocalStorage<{
  observer?: Observer;
  archive?: ArchiveReason;
}>();
const logger = LoggerUtils.getContextLogger('ProposalReasonCapture');

// Standalone clients have no archive consumer; do not pay for extraction.
export function isReasonCaptureEnabled(): boolean {
  return reasonWriteVersion() === 3 && !!observers.getStore()?.observer;
}

export async function withReasonObserver<T>(
  observer: Observer,
  run: () => Promise<T>,
  archive?: ArchiveReason,
): Promise<T> {
  // Pooled sockets may outlive the call. Release the observer and its closure.
  const scope = { observer, archive };
  try {
    return await observers.run(scope, run);
  } finally {
    scope.observer = undefined;
    scope.archive = undefined;
  }
}

function observe(
  operation: Operation,
  lookupId: string,
  reason: Reason,
  sources: SourceArtifact[],
  dom?: RenderedDomInput,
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
): void {
  observe('browser', lookupId, reason, [], dom);
}

// Keep only the paired parser result and section inside this notice's job.
interface ArchiveReason {
  num: number;
  legacy?: string;
  text?: string;
  originVersion?: number;
  chosen?: string;
}

export function withArchiveReason<T>(
  num: number,
  run: () => Promise<T>,
): Promise<T> {
  if (reasonWriteVersion() !== 3) return run();
  const archive: ArchiveReason = { num };
  return withReasonObserver(
    ({ reason, provider, dom, section }) => {
      archive.legacy = canonicalizeProposalReason(reason) ?? undefined;
      archive.text =
        (provider || dom) && section?.text.trim() ? section.text : undefined;
      archive.chosen = undefined;
    },
    run,
    archive,
  );
}

function currentArchive(num: number) {
  const archive = observers.getStore()?.archive;
  return archive?.num === num ? archive : undefined;
}

export function rememberReasonOrigin(num: number, version?: number) {
  const archive = currentArchive(num);
  if (archive) archive.originVersion = version;
}

export function resolveArchiveReason(
  num: number,
  incoming: Reason,
  before: Reason,
): string | null {
  const legacy = canonicalizeProposalReason(incoming);
  if (reasonWriteVersion() !== 3)
    return legacy ?? canonicalizeProposalReason(before);
  if (!legacy) return before ?? null;
  const archive = currentArchive(num);
  const paired = archive?.legacy === legacy ? archive : undefined;
  const candidate = paired?.text ?? incoming;
  // Only pre-v3 records may have lost a boundary such as A<br>B -> AB.
  const legacyMatch =
    paired?.text &&
    paired.originVersion != null &&
    paired.originVersion < 3 &&
    sameProposalReason(before, legacy, 2);
  const chosen =
    before && (legacyMatch || sameProposalReason(before, candidate, 3))
      ? before
      : candidate;
  if (paired) paired.chosen = chosen;
  return chosen;
}

export function matchesCapturedReason(
  num: number,
  latest: string,
  incoming: string,
  version: number,
) {
  const archive = currentArchive(num);
  if (
    archive?.chosen &&
    archive.legacy === canonicalizeProposalReason(incoming)
  )
    return latest === archive.chosen;
  return sameProposalReason(latest, incoming, version);
}
