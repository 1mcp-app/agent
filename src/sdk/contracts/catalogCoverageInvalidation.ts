// One process-local observer per adapter. No SDK objects or wire notifications
// cross this boundary; the adapter reports only an owned catalog coverage loss.
const revisions = new WeakMap<object, number>();
const lostCoverage = new WeakSet<object>();
type CatalogNotificationKind = 'tools' | 'resources' | 'prompts';
const subscriptionCoverage = new WeakMap<object, ReadonlySet<CatalogNotificationKind>>();

export function hasConfirmedCatalogCoverage(source: object, kind: CatalogNotificationKind): boolean {
  return !lostCoverage.has(source) && subscriptionCoverage.get(source)?.has(kind) === true;
}

/** Only an owned, acknowledged catalog subscription establishes modern coverage. */
export function reportCatalogSubscriptionCoverage(source: object, kinds: readonly CatalogNotificationKind[]): void {
  const previous = subscriptionCoverage.get(source);
  const next = new Set(kinds);
  const recovered = lostCoverage.delete(source);
  subscriptionCoverage.set(source, next);
  if (!recovered && previous && previous.size === next.size && [...previous].every((kind) => next.has(kind))) return;
  revisions.set(source, getCatalogCoverageRevision(source) + 1);
  if (recovered || previous) observers.get(source)?.();
}

export function getCatalogCoverageRevision(source: object): number {
  return revisions.get(source) ?? 0;
}

export function hasLostCatalogCoverage(source: object): boolean {
  return lostCoverage.has(source);
}

/** Negotiated recovery must fence pre-recovery discoveries before they can be reused. */
export function reportCatalogCoverageRestored(source: object): void {
  if (!lostCoverage.delete(source)) return;
  revisions.set(source, getCatalogCoverageRevision(source) + 1);
  observers.get(source)?.();
}

const observers = new WeakMap<object, () => void>();

export function observeCatalogCoverageLoss(source: object, invalidate: () => void): void {
  if (observers.has(source)) throw new Error('Catalog coverage observer is already registered');
  observers.set(source, invalidate);
}

/** Revoke admitted routes synchronously before any owner callback can dispatch. */
export function reportCatalogCoverageLoss(source: object): void {
  lostCoverage.add(source);
  subscriptionCoverage.delete(source);
  revisions.set(source, getCatalogCoverageRevision(source) + 1);
  observers.get(source)?.();
}
