import type { ExcelHeaderPlanningInput } from './data-source/excel-header-source';
import type { SheetMeta, WorkbookMeta } from './data-source/interface';
import {
    plan_cell_highlight_mutation,
    type CellHighlightCommandInput,
} from './cell-highlight-command';
import {
    count_cell_highlights,
    sanitize_cell_highlight_state,
} from './cell-highlights';
import { highlight_state_deltas } from './highlight-delta';
import {
    canonical_file_key,
    type FileRefreshWatcher,
    type FileRefreshWatcherEventKind,
    type FileRefreshWatcherFactory,
} from './file-refresh-watcher';
import { compare_authority } from './authority-order';
import {
    create_resource_identity,
    is_provider_state_key,
    type ResourceIdentity,
    type ResourceUriLike,
} from './resource-identity';
import type { ExcelHeaderOverride } from './data-source/interface';
import { normalize_host_state, plan_excel_override_state } from './excel-header-plan';
import type { HiddenRowChange } from './header-hidden-rows';
import type {
    AuthorityFileStateStore,
    AuthorityTransactionFinalizeResult,
    AuthorityTransactionKind,
    DurableFileAuthority,
    FileStateLease,
    FileStateSnapshot,
} from './state';
import type {
    CellHighlightState,
    ExcelHeaderChange,
    HighlightCellDelta,
    PerFileState,
} from './types';
import {
    reconcile_finalization,
    type FinalizationReconciliation,
} from './finalization-reconciliation';
import { deep_clone_and_freeze } from './immutable';
import {
    cleanup_authority,
    discard_authority,
    finalize_authority,
    read_authority,
    release_authority_fallback,
    stage_authority,
} from './state-authority';

export interface FileAuthoritySnapshot extends DurableFileAuthority {
    readonly fileKey: string;
}

export interface AuthorityOperationToken<
    Kind extends AuthorityTransactionKind = AuthorityTransactionKind,
> {
    readonly ordinal: number;
    readonly kind: Kind;
    readonly basis: FileAuthoritySnapshot;
    readonly id: string;
}

export type AuthorityOperationStart<
    Kind extends AuthorityTransactionKind = AuthorityTransactionKind,
> =
    | { readonly type: 'started'; readonly token: AuthorityOperationToken<Kind> }
    | { readonly type: 'rejected'; readonly basis: FileAuthoritySnapshot };

export interface AuthorityCommitTurn {
    readonly operationOrdinal: number;
}

export type AuthorityCommitTurnResult =
    | { readonly type: 'granted'; readonly turn: AuthorityCommitTurn }
    | { readonly type: 'rejected' };

export interface AuthorityCommitReceiptBase {
    readonly operationKind: AuthorityTransactionKind;
    readonly operationOrdinal: number;
    readonly previousBasis: FileAuthoritySnapshot;
    readonly resultingBasis: FileAuthoritySnapshot;
    readonly stateSnapshot: Readonly<FileStateSnapshot>;
}

export interface PhysicalAuthorityCommitReceipt extends AuthorityCommitReceiptBase {
    readonly operationKind: 'physical';
    readonly digest: string;
}

export interface ProjectionAuthorityCommitReceipt extends AuthorityCommitReceiptBase {
    readonly operationKind: 'projection';
}

export type AuthorityCommitReceipt =
    | PhysicalAuthorityCommitReceipt
    | ProjectionAuthorityCommitReceipt;

export type AuthorityCommitReceiptFor<Kind extends AuthorityTransactionKind> =
    Kind extends 'physical'
        ? PhysicalAuthorityCommitReceipt
        : ProjectionAuthorityCommitReceipt;

export type SuccessfulAuthorityFinalization =
    | Extract<AuthorityTransactionFinalizeResult, { type: 'finalized' }>
    | Extract<FinalizationReconciliation, { type: 'committed' }>;

export interface ExcelHeaderOperationReceipt extends ProjectionAuthorityCommitReceipt {
    readonly requestId: string;
    readonly sheetIndex: number;
    readonly sheetName: string;
    /** The worksheet's stable identity when it has one: a reload can rename or move it. */
    readonly worksheetId?: string;
    /** `'auto'`: the worksheet's override was removed. */
    readonly override: ExcelHeaderOverride | 'auto';
    readonly originToken: symbol;
    /**
     * What this write changed for the worksheet, taken across the
     * compare-and-set. A subscriber sees only the committed state, and the
     * state it replaced may already have held another window's change.
     */
    readonly change: ExcelHeaderChange;
}

export type ExcelHeaderCommitResult =
    | { readonly type: 'committed'; readonly receipt: ExcelHeaderOperationReceipt }
    /**
     * `change` is present when the commit is established and only what
     * followed it failed. Absent, the header may or may not have been stored.
     */
    | { readonly type: 'indeterminate'; readonly error: string; readonly change?: ExcelHeaderChange }
    | { readonly type: 'rejected'; readonly error: string };

export interface CommitExcelHeaderCommand {
    readonly requestId: string;
    readonly sheetIndex: number;
    readonly sheetName: string;
    readonly worksheetId?: string;
    readonly override: ExcelHeaderOverride | 'auto';
    readonly clearHiddenRows?: boolean;
    /** `null`, with `hiddenRowChange`: "on, with no row to use". */
    readonly headerSourceRow?: number | null;
    readonly targetPlanningInput?: ExcelHeaderPlanningInput;
    /** A header target's rows to hide and show; see `plan_excel_override_state`. */
    readonly hiddenRowChange?: HiddenRowChange;
    readonly originToken: symbol;
    readonly expectedPhysicalRevision: number;
    readonly expectedPhysicalDigest?: string;
    readonly planningInput: ExcelHeaderPlanningInput;
    readonly stateStore: AuthorityFileStateStore;
    /**
     * Asked again at every planning boundary, through finalization: why the
     * command may no longer commit (another panel became the editing owner
     * mid-commit), or undefined while it may.
     */
    readonly admissionRefusal?: () => string | undefined;
    /** The append schema fingerprint of a projected sheet; see `plan_excel_override_state`. */
    readonly appendSchemaFingerprint?: (sheet: SheetMeta) => string;
}

export type ExcelHeaderSubscriber = (receipt: ExcelHeaderOperationReceipt) => void | Promise<void>;

export interface CellHighlightCommitReceipt {
    readonly requestId: string;
    readonly scope:
        | { readonly type: 'selection'; readonly sheetIndex: number }
        | { readonly type: 'all' };
    readonly originToken: symbol;
    readonly authority: FileAuthoritySnapshot;
    readonly stateSnapshot: Readonly<FileStateSnapshot>;
    readonly affectedCells: number;
    /**
     * The cells this gesture moved, taken across the compare-and-set.
     *
     * Computed here because this is the only place both sides are in hand. A
     * subscriber sees only the committed state, and the state it replaced may
     * already have included another window's change — so a delta derived from the
     * published state could attribute that change to this gesture.
     */
    readonly deltas: readonly HighlightCellDelta[];
}

export interface CellHighlightAuthorityCommandBase {
    readonly requestId: string;
    readonly originToken: symbol;
    readonly expectedAuthorityRevision: number;
    readonly expectedPhysicalRevision: number;
    readonly expectedProjectionRevision?: number;
    readonly expectedPhysicalDigest: string;
    readonly meta: WorkbookMeta;
    readonly stateStore: AuthorityFileStateStore;
    readonly isCurrent: () => boolean;
}

export interface ApplyCellHighlightsCommand
    extends CellHighlightAuthorityCommandBase, CellHighlightCommandInput {
    readonly mapDisplayRowsToSource: Parameters<typeof plan_cell_highlight_mutation>[1]['mapDisplayRowsToSource'];
    readonly displayRowForSource: Parameters<typeof plan_cell_highlight_mutation>[1]['displayRowForSource'];
}

export type ClearAllCellHighlightsCommand = CellHighlightAuthorityCommandBase;

export type CellHighlightCommitResult =
    | { readonly type: 'committed'; readonly receipt: CellHighlightCommitReceipt }
    | { readonly type: 'rejected'; readonly error: string };

export type CellHighlightSubscriber = (
    receipt: CellHighlightCommitReceipt,
) => void | Promise<void>;

export type FileRefreshReason =
    | 'watcherChange'
    | 'watcherCreate'
    | 'watcherDelete'
    | 'postSave'
    | 'projectionRecovery';

export interface FileRefreshEvent {
    readonly refreshRevision: number;
    readonly episode: number;
    readonly reason: FileRefreshReason;
    readonly priority: 'normal' | 'high';
    /** The exact bytes written by the save that requested this episode. */
    readonly savedDigest?: string;
}

export type FileRefreshSubscriberResult =
    | { readonly type: 'completed' }
    | { readonly type: 'superseded' }
    | { readonly type: 'disposed' }
    | { readonly type: 'failed'; readonly error: unknown };

export type FileRefreshSubscriber = (
    event: FileRefreshEvent,
) => void | FileRefreshSubscriberResult | Promise<void | FileRefreshSubscriberResult>;

export type FileRefreshRequestResult =
    | { readonly type: 'completed'; readonly event: FileRefreshEvent }
    | { readonly type: 'disposed' };

export interface FileRefreshSubscription {
    /** Hold watcher dispatch across the final checked-write boundary. A following
     * postSave request absorbs the held batch; cancel releases it normally. */
    reserve_post_save(): { cancel(): void };
    request(reason: 'postSave', savedDigest: string): Promise<FileRefreshRequestResult>;
    dispose(): void;
}

interface RefreshRequestState {
    dispose(): void;
}

interface RefreshSubscriberState {
    readonly listener: FileRefreshSubscriber;
    readonly requests: Set<RefreshRequestState>;
    disposed: boolean;
    postSaveReservations: number;
}

interface PendingRefreshBatch {
    revision: number;
    reason: Exclude<FileRefreshReason, 'postSave' | 'projectionRecovery'>;
}

interface OperationState {
    valid: boolean;
    requested: boolean;
    turnPromise?: Promise<AuthorityCommitTurnResult>;
    readonly digest?: string;
}

interface TurnInternal extends AuthorityCommitTurn {
    readonly token: AuthorityOperationToken;
    phase: 'granted' | 'finalizing';
}

interface TurnRequest {
    readonly token: AuthorityOperationToken;
    readonly promise: Promise<AuthorityCommitTurnResult>;
    readonly resolve: (result: AuthorityCommitTurnResult) => void;
}

interface FileCoordinatorEntry {
    readonly fileKey: string;
    readonly statePath: string;
    readonly identity: ResourceIdentity;
    stateTail: Promise<void>;
    cellHighlightTail: Promise<void>;
    initialization: 'idle' | 'initializing' | 'ready';
    readonly aliases: Set<string>;
    readonly registrations: Map<string, Promise<void>>;
    stateLease?: FileStateLease;
    stateStore?: AuthorityFileStateStore;
    attachments: number;
    operations: number;
    nextOrdinal: number;
    authority: DurableFileAuthority;
    readonly states: Map<AuthorityOperationToken, OperationState>;
    readonly requests: Map<AuthorityOperationToken, TurnRequest>;
    activeTurn?: TurnInternal;
    readonly subscribers: Set<ExcelHeaderSubscriber>;
    readonly cellHighlightSubscribers: Set<CellHighlightSubscriber>;
    readonly refreshSubscribers: Set<RefreshSubscriberState>;
    refreshWatcher?: FileRefreshWatcher;
    refreshWatcherListener?: { dispose(): void };
    refreshRevision: number;
    refreshEpisode: number;
    refreshRequests: number;
    refreshReservations: number;
    pendingRefresh?: PendingRefreshBatch;
    pendingRefreshFlushes: number;
    readonly warnedKeys: Set<string>;
    /** See `FileCoordinatorAttachment.save_revision`. */
    saveRevision: number;
    /** State writes under way; see `FileCoordinatorAttachment.write_undigested`. */
    readonly undigestedWrites: Set<Promise<void>>;
    /** Settles once the digest being committed is; undefined when none is. */
    digestCommit?: Promise<void>;
    /** See `FileCoordinatorAttachment.note_digest`. */
    digestNoted?: { readonly digest: string; readonly fileRevision: string };
}

/** Shared, because a no-op gesture is the common case and every one of them
 *  would otherwise allocate and freeze its own empty array. */
const NO_HIGHLIGHT_DELTAS: readonly HighlightCellDelta[] = Object.freeze([]);

const entries = new Map<string, FileCoordinatorEntry>();

export { canonical_file_key } from './file-refresh-watcher';

function snapshot(entry: FileCoordinatorEntry): FileAuthoritySnapshot {
    return Object.freeze({ fileKey: entry.fileKey, ...structuredClone(entry.authority) });
}

function dispose_best_effort(disposable: { dispose(): void } | undefined): void {
    try {
        disposable?.dispose();
    } catch (error) {
        console.error('Failed to dispose a file refresh resource', error);
    }
}

function cleanup(entry: FileCoordinatorEntry): void {
    if (
        entry.attachments === 0
        && entry.operations === 0
        && entry.subscribers.size === 0
        && entry.cellHighlightSubscribers.size === 0
        && entry.refreshSubscribers.size === 0
        && entry.refreshRequests === 0
        && entry.refreshReservations === 0
        && entry.pendingRefreshFlushes === 0
        && entries.get(entry.fileKey) === entry
    ) {
        dispose_best_effort(entry.refreshWatcherListener);
        entry.refreshWatcherListener = undefined;
        dispose_best_effort(entry.refreshWatcher);
        entry.refreshWatcher = undefined;
        entries.delete(entry.fileKey);
        if (entry.stateStore) release_authority_fallback(entry.stateStore, entry.statePath);
        void entry.stateLease?.release().catch((error) => {
            console.error('Failed to release file state lease', error);
        });
        entry.stateLease = undefined;
    }
}

function watcher_reason(
    kind: FileRefreshWatcherEventKind,
): Exclude<FileRefreshReason, 'postSave' | 'projectionRecovery'> {
    if (kind === 'create') return 'watcherCreate';
    if (kind === 'delete') return 'watcherDelete';
    return 'watcherChange';
}

function invoke_refresh_subscribers(
    entry: FileCoordinatorEntry,
    event: FileRefreshEvent,
    requester?: RefreshSubscriberState,
): Promise<void> | undefined {
    let requester_completion: Promise<void> | undefined;
    for (const subscriber of [...entry.refreshSubscribers]) {
        const delivered = deep_clone_and_freeze(event);
        let completion: Promise<void>;
        try {
            completion = Promise.resolve(subscriber.listener(delivered)).then(() => undefined);
        } catch (error) {
            console.error('Failed to refresh a file view', error);
            completion = Promise.resolve();
        }
        const safe_completion = completion.catch((error) => {
            console.error('Failed to refresh a file view', error);
        });
        if (subscriber === requester) requester_completion = safe_completion;
        else void safe_completion;
    }
    return requester_completion;
}

function dispatch_refresh(
    entry: FileCoordinatorEntry,
    revision: number,
    reason: FileRefreshReason,
    priority: 'normal' | 'high',
    requester?: RefreshSubscriberState,
    saved_digest?: string,
): { event: FileRefreshEvent; completion?: Promise<void> } {
    const event = deep_clone_and_freeze({
        refreshRevision: revision,
        episode: ++entry.refreshEpisode,
        reason,
        priority,
        ...(saved_digest !== undefined ? { savedDigest: saved_digest } : {}),
    });
    return {
        event,
        completion: invoke_refresh_subscribers(entry, event, requester),
    };
}

function dispatch_projection_recovery(entry: FileCoordinatorEntry): void {
    const revision = ++entry.refreshRevision;
    entry.pendingRefresh = undefined;
    dispatch_refresh(entry, revision, 'projectionRecovery', 'high');
}

function schedule_pending_refresh(
    entry: FileCoordinatorEntry,
    batch: PendingRefreshBatch,
): void {
    entry.pendingRefreshFlushes += 1;
    queueMicrotask(() => {
        try {
            if (
                entry.pendingRefresh !== batch
                || entry.refreshReservations > 0
            ) return;
            entry.pendingRefresh = undefined;
            dispatch_refresh(entry, batch.revision, batch.reason, 'normal');
        } finally {
            entry.pendingRefreshFlushes -= 1;
            cleanup(entry);
        }
    });
}

function queue_watcher_refresh(
    entry: FileCoordinatorEntry,
    kind: FileRefreshWatcherEventKind,
): void {
    const revision = ++entry.refreshRevision;
    const next_reason = watcher_reason(kind);
    const pending = entry.pendingRefresh;
    if (pending) {
        pending.revision = revision;
        if (next_reason !== 'watcherChange' || pending.reason === 'watcherChange') {
            pending.reason = next_reason;
        }
        return;
    }

    const batch: PendingRefreshBatch = { revision, reason: next_reason };
    entry.pendingRefresh = batch;
    schedule_pending_refresh(entry, batch);
}

function ensure_refresh_watcher(
    entry: FileCoordinatorEntry,
    factory: FileRefreshWatcherFactory,
): void {
    if (entry.refreshWatcher) return;
    const watcher = factory.create(entry.identity);
    try {
        entry.refreshWatcherListener = watcher.on_event((kind) => {
            queue_watcher_refresh(entry, kind);
        });
        entry.refreshWatcher = watcher;
    } catch (error) {
        dispose_best_effort(watcher);
        throw error;
    }
}

function entry_for(
    resource: ResourceUriLike | string,
    platform: NodeJS.Platform,
): FileCoordinatorEntry {
    const identity = create_resource_identity(resource, platform);
    let entry = entries.get(identity.key);
    if (!entry) {
        entry = {
            fileKey: identity.key,
            statePath: identity.stateKey,
            identity,
            stateTail: Promise.resolve(),
            cellHighlightTail: Promise.resolve(),
            initialization: 'idle',
            aliases: new Set(),
            registrations: new Map(),
            attachments: 0,
            operations: 0,
            nextOrdinal: 1,
            authority: {
                commitSequence: 0,
                authorityRevision: 0,
                physicalRevision: 0,
                projectionRevision: 0,
            },
            states: new Map(),
            requests: new Map(),
            subscribers: new Set(),
            cellHighlightSubscribers: new Set(),
            refreshSubscribers: new Set(),
            refreshRevision: 0,
            refreshEpisode: 0,
            refreshRequests: 0,
            refreshReservations: 0,
            pendingRefreshFlushes: 0,
            warnedKeys: new Set(),
            saveRevision: 0,
            undigestedWrites: new Set(),
        };
        entries.set(identity.key, entry);
    }
    return entry;
}

function canonical_state_key(entry: FileCoordinatorEntry, candidate: string): string {
    if (is_provider_state_key(candidate)) return candidate;
    return canonical_file_key(candidate, entry.identity.platform);
}

function register_store(
    entry: FileCoordinatorEntry,
    identity: ResourceIdentity,
    store: AuthorityFileStateStore | undefined,
): Promise<void> {
    if (!store) {
        entry.initialization = 'ready';
        return Promise.resolve();
    }
    if (entry.aliases.has(identity.registrationKey)) return Promise.resolve();
    const pending = entry.registrations.get(identity.registrationKey);
    if (pending) return pending;

    const had_ready_baseline = entry.initialization === 'ready' || entry.aliases.size > 0;
    if (!had_ready_baseline) entry.initialization = 'initializing';
    entry.operations += 1;
    entry.stateStore ??= store;
    const work = entry.stateTail.then(async () => {
        // A provider resource never adopts the entry at its bare fsPath. That
        // key is a local file's: every build that writes this store already keys
        // provider resources by their full URI, so copying it in put a local
        // file's draft into a different file, and Save wrote it there.
        if (!entry.stateLease) {
            entry.stateLease = store.lease_entry
                ? await store.lease_entry(
                    entry.statePath,
                    (candidate) => canonical_state_key(entry, candidate),
                )
                : undefined;
        }
        if (!entry.stateLease && entry.identity.kind === 'file') {
            await store.canonicalize_path?.(
                entry.statePath,
                (candidate) => canonical_state_key(entry, candidate),
            );
        } else if (entry.stateLease && identity.registrationKey !== entry.identity.registrationKey) {
            await store.canonicalize_path?.(
                entry.statePath,
                (candidate) => canonical_state_key(entry, candidate),
            );
        }
        if (
            identity.kind === 'file'
            && identity.uri.fsPath !== entry.statePath
        ) {
            const [stable, alias, stable_authority] = await Promise.all([
                store.read(entry.statePath),
                store.read(identity.uri.fsPath),
                read_authority(store, entry.statePath),
            ]);
            if (Object.keys(stable.state).length === 0 && Object.keys(alias.state).length > 0) {
                const copied = await store.compare_and_set(
                    entry.statePath,
                    stable.revision,
                    alias.state as PerFileState,
                    undefined,
                    {
                        expectedAuthorityRevision: stable_authority.authorityRevision,
                        expectedPhysicalRevision: stable_authority.physicalRevision,
                        expectedProjectionRevision: stable_authority.projectionRevision,
                    },
                );
                const installed = install_authority(entry, copied.authority);
                if (installed.type === 'invalid') {
                    throw new Error('The persisted file authority diverged during alias migration.');
                }
                if (copied.type !== 'committed') {
                    throw new Error('Alias state migration conflicted with persisted file state.');
                }
            }
        }
        const observed = await read_authority(store, entry.statePath);
        const installed = install_authority(entry, observed);
        if (installed.type === 'invalid') {
            throw new Error('The persisted file authority diverged during initialization.');
        }
        entry.aliases.add(identity.registrationKey);
        entry.initialization = 'ready';
        void cleanup_authority(store, entry.statePath).catch(() => {});
    });
    const exposed = work.then(
        () => {
            entry.registrations.delete(identity.registrationKey);
            entry.operations -= 1;
            cleanup(entry);
        },
        (error: unknown) => {
            entry.initialization = entry.aliases.size > 0 || had_ready_baseline
                ? 'ready'
                : 'idle';
            entry.registrations.delete(identity.registrationKey);
            entry.operations -= 1;
            cleanup(entry);
            throw error;
        },
    );
    entry.registrations.set(identity.registrationKey, exposed);
    entry.stateTail = exposed.catch(() => {});
    return exposed;
}

function activate_turn(entry: FileCoordinatorEntry): void {
    if (entry.activeTurn) return;
    const request = [...entry.requests.values()]
        .filter(({ token }) => entry.states.get(token)?.valid)
        .sort((a, b) => a.token.ordinal - b.token.ordinal)[0];
    if (!request) return;
    entry.requests.delete(request.token);
    const turn: TurnInternal = {
        operationOrdinal: request.token.ordinal,
        token: request.token,
        phase: 'granted',
    };
    entry.activeTurn = turn;
    request.resolve({ type: 'granted', turn });
}

function finish(entry: FileCoordinatorEntry, token: AuthorityOperationToken): void {
    const state = entry.states.get(token);
    if (!state) return;
    const request = entry.requests.get(token);
    if (request) {
        entry.requests.delete(token);
        request.resolve({ type: 'rejected' });
    }
    entry.states.delete(token);
    entry.operations -= 1;
    activate_turn(entry);
    cleanup(entry);
}

function reject_operation(
    entry: FileCoordinatorEntry,
    token: AuthorityOperationToken,
    state: OperationState,
): void {
    state.valid = false;
    const request = entry.requests.get(token);
    if (request) {
        entry.requests.delete(token);
        request.resolve({ type: 'rejected' });
    }
}

function invalidate(
    entry: FileCoordinatorEntry,
    physical_change: boolean,
    digest: string,
): void {
    for (const [token, state] of entry.states) {
        if (!state.valid || entry.activeTurn?.token === token) continue;
        if (
            (token.kind === 'physical' && state.digest !== digest)
            || (token.kind === 'projection' && physical_change)
        ) reject_operation(entry, token, state);
    }
    activate_turn(entry);
}

type AuthorityInstallResult =
    | { type: 'installed'; previous: FileAuthoritySnapshot; current: FileAuthoritySnapshot }
    | { type: 'unchanged'; current: FileAuthoritySnapshot }
    | { type: 'stale'; current: FileAuthoritySnapshot }
    | { type: 'invalid'; current: FileAuthoritySnapshot };

function invalidate_after_authority_install(
    entry: FileCoordinatorEntry,
    finishing: AuthorityOperationToken | undefined,
    previous: FileAuthoritySnapshot,
    observed: DurableFileAuthority,
): void {
    const physical_change = previous.physicalRevision !== observed.physicalRevision
        || previous.physicalDigest !== observed.physicalDigest;
    const projection_change = previous.projectionRevision !== observed.projectionRevision;
    for (const [token, state] of entry.states) {
        if (!state.valid || token === finishing) continue;
        if (
            (
                physical_change
                && (
                    token.kind === 'projection'
                    || state.digest !== observed.physicalDigest
                )
            )
            || (
                projection_change
                && token.kind === 'projection'
                && (finishing === undefined || token.ordinal < finishing.ordinal)
            )
        ) reject_operation(entry, token, state);
    }
    activate_turn(entry);
}

function exact_finalizing_projection_token(
    entry: FileCoordinatorEntry,
    candidate: DurableFileAuthority,
): AuthorityOperationToken | undefined {
    const turn = entry.activeTurn;
    if (turn?.phase !== 'finalizing' || turn.token.kind !== 'projection') return undefined;
    const current = entry.authority;
    if (
        candidate.commitSequence !== current.commitSequence + 1
        || candidate.authorityRevision !== current.authorityRevision + 1
        || candidate.projectionRevision !== current.projectionRevision + 1
        || candidate.physicalRevision !== current.physicalRevision
        || candidate.physicalDigest !== current.physicalDigest
    ) return undefined;
    return turn.token;
}

function install_authority(
    entry: FileCoordinatorEntry,
    candidate: DurableFileAuthority,
    finishing?: AuthorityOperationToken,
): AuthorityInstallResult {
    const previous = snapshot(entry);
    const relation = compare_authority(candidate, entry.authority);
    if (relation === 'equal') return { type: 'unchanged', current: previous };
    if (relation === 'dominated') return { type: 'stale', current: previous };
    if (relation === 'divergent') return { type: 'invalid', current: previous };
    const effective_finishing = finishing
        ?? exact_finalizing_projection_token(entry, candidate);
    entry.authority = structuredClone(candidate);
    invalidate_after_authority_install(entry, effective_finishing, previous, candidate);
    return { type: 'installed', previous, current: snapshot(entry) };
}

export interface FileCoordinatorAttachment {
    readonly statePath: string;
    authority(): FileAuthoritySnapshot;
    state_ready(): Promise<void>;
    begin_physical(expectedAuthorityRevision: number, digest: string): AuthorityOperationStart<'physical'>;
    operation_is_current(token: AuthorityOperationToken): boolean;
    state_write_is_current(authorityRevision: number): boolean;
    observe_state_authority(authority: DurableFileAuthority): FileAuthoritySnapshot;
    request_commit_turn(token: AuthorityOperationToken): Promise<AuthorityCommitTurnResult>;
    start_finalization(turn: AuthorityCommitTurn): void;
    finalize_authority_commit<Kind extends AuthorityTransactionKind>(
        token: AuthorityOperationToken<Kind>,
        turn: AuthorityCommitTurn,
        finalized: SuccessfulAuthorityFinalization,
        finalizationBasis: FileAuthoritySnapshot,
    ): AuthorityCommitReceiptFor<Kind>;
    observe_advanced_authority(
        token: AuthorityOperationToken,
        turn: AuthorityCommitTurn,
        authority: DurableFileAuthority,
    ): FileAuthoritySnapshot;
    release_commit_turn(turn: AuthorityCommitTurn): void;
    cancel(token: AuthorityOperationToken): void;
    commit_excel_header(command: CommitExcelHeaderCommand): Promise<ExcelHeaderCommitResult>;
    subscribe_excel_headers(listener: ExcelHeaderSubscriber): { dispose(): void };
    apply_cell_highlights(command: ApplyCellHighlightsCommand): Promise<CellHighlightCommitResult>;
    clear_all_cell_highlights(command: ClearAllCellHighlightsCommand): Promise<CellHighlightCommitResult>;
    subscribe_cell_highlights(listener: CellHighlightSubscriber): { dispose(): void };
    subscribe_refresh(
        listener: FileRefreshSubscriber,
        factory: FileRefreshWatcherFactory,
    ): FileRefreshSubscription;
    mark_warning_seen(key: string): boolean;
    /**
     * How many times any panel of this file in this process has started or
     * ended writing a Save (`bump_save_revision`). A panel reads it before
     * and after reading the file, to tell whether bytes it adopts may hold
     * a Save another panel wrote.
     */
    save_revision(): number;
    /** Count a Save's write starting, or ending however it ended; returns the new revision. */
    bump_save_revision(): number;
    /**
     * Run a state write of a panel that shows the file before its digest was
     * read, or of any while a digest is committed. A `commit_digest`, that
     * panel's or another's, can move the authority the write is checked
     * against, so the two take turns. Runs at once unless a commit is under way.
     */
    write_undigested(write: () => Promise<void>): Promise<void>;
    /**
     * Commit a digest, after the `write_undigested` under way and before those
     * that arrive meanwhile. `check` runs right before `commit`, once nothing
     * is under way, and again when a write began during it; writes do not wait
     * for it. The digest is not committed when it rejects.
     */
    commit_digest(check: () => Promise<void>, commit: () => Promise<void>): Promise<void>;
    /** Settles once the digest being committed is; undefined when none is. */
    digest_commit(): Promise<void> | undefined;
    /** Remember which file, at which revision, a digest being committed was read of. */
    note_digest(digest: string, file_revision: string): void;
    /** Whether the digest of the authority is known to be of exactly this file, at this revision. */
    authority_is_of(file_revision: string): boolean;
    /** Whether the digest last read by any panel was of another file than this one, at this revision. */
    another_file_noted(file_revision: string | undefined): boolean;
    /**
     * Whether this panel may show the file before its digest is read: when no
     * other has it open. What was noted before is forgotten then, so that a
     * note is always of what the path named later than this panel's file.
     */
    may_defer_digest(): boolean;
    dispose(): void;
}

export function acquire_file_coordinator(
    resource: ResourceUriLike | string,
    state_store?: AuthorityFileStateStore,
    platform: NodeJS.Platform = process.platform,
): FileCoordinatorAttachment {
    const identity = create_resource_identity(resource, platform);
    const entry = entry_for(identity.uri, platform);
    entry.attachments += 1;
    void register_store(entry, identity, state_store).catch(() => {});
    let disposed = false;

    const execute_cell_highlight_command = (
        command: ApplyCellHighlightsCommand | ClearAllCellHighlightsCommand,
    ): Promise<CellHighlightCommitResult> => {
        if (disposed) {
            return Promise.resolve({
                type: 'rejected',
                error: 'The table view is no longer available.',
            });
        }
        const predecessor = entry.cellHighlightTail;
        let release!: () => void;
        entry.cellHighlightTail = new Promise<void>((resolve) => { release = resolve; });
        entry.operations += 1;

        const run = async (): Promise<CellHighlightCommitResult> => {
            await predecessor;
            await register_store(entry, identity, state_store);
            const basis_is_current = () => {
                const current = snapshot(entry);
                return command.isCurrent()
                    && current.authorityRevision === command.expectedAuthorityRevision
                    && current.physicalRevision === command.expectedPhysicalRevision
                    && (
                        command.expectedProjectionRevision === undefined
                        || current.projectionRevision === command.expectedProjectionRevision
                    )
                    && current.physicalDigest === command.expectedPhysicalDigest
                    && entry.activeTurn?.phase !== 'finalizing';
            };
            if (!basis_is_current()) {
                return { type: 'rejected', error: 'The workbook changed before the highlights could be saved.' };
            }
            let state_snapshot = await command.stateStore.read(entry.statePath);
            for (let conflicts = 0; conflicts < 16; conflicts += 1) {
                if (!basis_is_current()) {
                    return { type: 'rejected', error: 'The workbook changed before the highlights could be saved.' };
                }

                let next: PerFileState;
                let changed: boolean;
                let affected_cells: number;
                let scope: CellHighlightCommitReceipt['scope'];
                // The state this attempt is diffed against, kept because a
                // compare-and-set conflict re-reads and loops: the delta must
                // describe the transition that actually committed, not the one an
                // earlier attempt planned.
                let previous_highlights: CellHighlightState | undefined;
                if ('selection' in command) {
                    const current = normalize_host_state(
                        state_snapshot.state,
                        command.meta.sheets,
                    );
                    const plan = plan_cell_highlight_mutation(command, {
                        current: current.cellHighlights,
                        meta: command.meta,
                        sourceDigest: command.expectedPhysicalDigest,
                        mapDisplayRowsToSource: command.mapDisplayRowsToSource,
                        displayRowForSource: command.displayRowForSource,
                    });
                    if (plan.type === 'rejected') return plan;
                    next = { ...current, cellHighlights: plan.state };
                    previous_highlights = current.cellHighlights;
                    changed = JSON.stringify(current.cellHighlights)
                        !== JSON.stringify(plan.state);
                    affected_cells = plan.affectedCells;
                    scope = { type: 'selection', sheetIndex: command.sheetIndex };
                } else {
                    const current = state_snapshot.state as PerFileState;
                    affected_cells = count_cell_highlights(
                        sanitize_cell_highlight_state(current.cellHighlights),
                    );
                    next = { ...current, cellHighlights: undefined };
                    previous_highlights = sanitize_cell_highlight_state(current.cellHighlights);
                    changed = current.cellHighlights !== undefined;
                    scope = { type: 'all' };
                }

                let committed: Readonly<FileStateSnapshot>;
                if (!changed) {
                    committed = state_snapshot;
                } else {
                    const result = await command.stateStore.compare_and_set(
                        entry.statePath,
                        state_snapshot.revision,
                        next,
                        basis_is_current,
                        {
                            expectedAuthorityRevision: command.expectedAuthorityRevision,
                            expectedPhysicalRevision: command.expectedPhysicalRevision,
                            expectedProjectionRevision: command.expectedProjectionRevision,
                        },
                    );
                    if (result.type === 'conflict') {
                        attachment.observe_state_authority(result.authority);
                        state_snapshot = result.snapshot;
                        continue;
                    }
                    committed = result.snapshot;
                }
                if (!basis_is_current()) {
                    return { type: 'rejected', error: 'The workbook changed before the highlights could be published.' };
                }
                const receipt: CellHighlightCommitReceipt = Object.freeze({
                    requestId: command.requestId,
                    scope: Object.freeze(scope),
                    originToken: command.originToken,
                    authority: snapshot(entry),
                    stateSnapshot: deep_clone_and_freeze(committed),
                    affectedCells: affected_cells,
                    // Empty when nothing changed, which is what a no-op gesture
                    // should record in a history: nothing.
                    deltas: changed
                        ? Object.freeze([...highlight_state_deltas(
                            previous_highlights,
                            next.cellHighlights,
                        )])
                        : NO_HIGHLIGHT_DELTAS,
                });
                for (const subscriber of [...entry.cellHighlightSubscribers]) {
                    try {
                        void Promise.resolve(subscriber(receipt)).catch((error) => {
                            console.error('Failed to publish cell highlights', error);
                        });
                    } catch (error) {
                        console.error('Failed to publish cell highlights', error);
                    }
                }
                return { type: 'committed', receipt };
            }
            return { type: 'rejected', error: 'The highlight state kept changing before it could be saved.' };
        };
        // Callers await this promise directly; map unexpected store failures
        // to a rejected result instead of escaping the message handler.
        return run().catch((error): CellHighlightCommitResult => ({
            type: 'rejected',
            error: error instanceof Error
                ? error.message
                : 'The highlight change could not be saved.',
        })).finally(() => {
            release();
            entry.operations -= 1;
            cleanup(entry);
        });
    };

    const attachment: FileCoordinatorAttachment = {
        statePath: entry.statePath,
        authority: () => snapshot(entry),
        state_ready: () => register_store(entry, identity, state_store),

        begin_physical(expectedAuthorityRevision, digest) {
            const basis = snapshot(entry);
            if (state_store && entry.initialization !== 'ready') {
                return { type: 'rejected', basis };
            }
            if (
                basis.authorityRevision !== expectedAuthorityRevision
                && basis.physicalDigest !== digest
            ) return { type: 'rejected', basis };
            invalidate(entry, basis.physicalDigest !== digest, digest);
            const token = Object.freeze({
                ordinal: entry.nextOrdinal++,
                kind: 'physical' as const,
                basis,
                id: `physical:${entry.fileKey}:${Date.now()}:${Math.random()}`,
            });
            entry.states.set(token, { valid: true, requested: false, digest });
            entry.operations += 1;
            return { type: 'started', token };
        },

        operation_is_current(token) {
            return entry.states.get(token)?.valid === true;
        },

        state_write_is_current(authorityRevision) {
            return entry.authority.authorityRevision === authorityRevision
                && entry.activeTurn?.phase !== 'finalizing';
        },

        observe_state_authority(authority) {
            const installed = install_authority(entry, authority);
            if (installed.type === 'invalid') {
                throw new Error('The observed state authority diverged from the installed authority.');
            }
            return installed.current;
        },

        request_commit_turn(token) {
            const state = entry.states.get(token);
            if (!state?.valid) return Promise.resolve({ type: 'rejected' });
            if (state.turnPromise) return state.turnPromise;
            state.requested = true;
            let resolve_request!: (result: AuthorityCommitTurnResult) => void;
            const promise = new Promise<AuthorityCommitTurnResult>((resolve) => {
                resolve_request = resolve;
            });
            state.turnPromise = promise;
            entry.requests.set(token, { token, promise, resolve: resolve_request });
            activate_turn(entry);
            return promise;
        },

        start_finalization(turn) {
            if (entry.activeTurn !== turn || entry.activeTurn.phase !== 'granted') {
                throw new Error('The authority commit turn cannot begin finalization.');
            }
            entry.activeTurn.phase = 'finalizing';
        },

        finalize_authority_commit(token, turn, finalized, finalizationBasis) {
            if (entry.activeTurn !== turn || entry.activeTurn.token !== token) {
                throw new Error('The authority commit turn is no longer active.');
            }
            const operation = entry.states.get(token);
            if (!operation) {
                throw new Error('The authority operation is no longer active.');
            }
            if (token.kind === 'physical' && operation.digest === undefined) {
                throw new Error('The physical authority operation has no digest.');
            }
            const installed = install_authority(entry, finalized.authority, token);
            entry.activeTurn = undefined;
            finish(entry, token);
            if (installed.type !== 'installed' && installed.type !== 'unchanged') {
                throw new Error('The finalized authority was not a monotonic advance.');
            }
            const base = {
                operationKind: token.kind,
                operationOrdinal: token.ordinal,
                previousBasis: installed.type === 'installed'
                    ? installed.previous
                    : finalizationBasis,
                resultingBasis: installed.current,
                stateSnapshot: finalized.snapshot,
            };
            const receipt = token.kind === 'physical'
                ? {
                    ...base,
                    operationKind: 'physical' as const,
                    digest: operation.digest as string,
                }
                : {
                    ...base,
                    operationKind: 'projection' as const,
                };
            return deep_clone_and_freeze(receipt) as AuthorityCommitReceiptFor<typeof token.kind>;
        },

        observe_advanced_authority(token, turn, authority) {
            if (entry.activeTurn !== turn || entry.activeTurn.token !== token) {
                throw new Error('The authority commit turn is no longer active.');
            }
            const installed = install_authority(entry, authority, token);
            entry.activeTurn = undefined;
            finish(entry, token);
            if (installed.type === 'invalid') {
                throw new Error('The observed authority was not a monotonic advance.');
            }
            return installed.current;
        },

        release_commit_turn(turn) {
            if (entry.activeTurn !== turn) return;
            const state = entry.states.get(entry.activeTurn.token);
            if (state) {
                state.requested = false;
                state.turnPromise = undefined;
            }
            entry.activeTurn = undefined;
            activate_turn(entry);
        },

        cancel(token) {
            if (
                entry.activeTurn?.token === token
                && entry.activeTurn.phase === 'finalizing'
            ) return;
            if (entry.activeTurn?.token === token) entry.activeTurn = undefined;
            finish(entry, token);
        },

        async commit_excel_header(command) {
            if (disposed) {
                return { type: 'rejected', error: 'The worksheet view is no longer available.' };
            }
            entry.operations += 1;
            let token: AuthorityOperationToken<'projection'> | undefined;
            let receipt: ExcelHeaderOperationReceipt | undefined;
            let recovery_required = false;
            // Past this point a failure may have written the header, so it is
            // indeterminate rather than refused.
            let finalization_started = false;
            // Set once the commit is established: finalization answered
            // `finalized`, or reconciliation proved `committed`. Every
            // indeterminate answer after that carries it, because the write
            // is known to be this request's. Before it, nothing says who wrote
            // what the durable state holds.
            let established_change: ExcelHeaderChange | undefined;
            const indeterminate = (error: string): ExcelHeaderCommitResult => {
                recovery_required = true;
                return {
                    type: 'indeterminate',
                    error,
                    ...(established_change === undefined ? {} : { change: established_change }),
                };
            };
            try {
                await register_store(entry, identity, state_store);
                const basis = snapshot(entry);
                const physical_basis_is_current = () => {
                    const current = snapshot(entry);
                    return current.physicalRevision === command.expectedPhysicalRevision
                        && current.physicalDigest === command.expectedPhysicalDigest;
                };
                if (!physical_basis_is_current()) {
                    return { type: 'rejected', error: 'The worksheet changed before the header request arrived.' };
                }
                for (const [older, state] of entry.states) {
                    if (
                        older.kind === 'projection'
                        && state.valid
                        && !state.requested
                        && entry.activeTurn?.token !== older
                    ) reject_operation(entry, older, state);
                }
                token = Object.freeze({
                    ordinal: entry.nextOrdinal++,
                    kind: 'projection' as const,
                    basis,
                    id: `projection:${entry.fileKey}:${command.requestId}:${Math.random()}`,
                });
                entry.states.set(token, { valid: true, requested: false });
                const planning_is_current = () => (
                    token !== undefined
                    && attachment.operation_is_current(token)
                    && physical_basis_is_current()
                    && command.admissionRefusal?.() === undefined
                );
                const stale = (): ExcelHeaderCommitResult => ({
                    type: 'rejected',
                    error: command.admissionRefusal?.()
                        ?? 'The worksheet changed before the header setting could be saved.',
                });
                let conflicts = 0;
                const retry_or_reject = (): ExcelHeaderCommitResult | undefined => {
                    if (conflicts >= 3) {
                        return {
                            type: 'rejected',
                            error: 'The worksheet kept changing before the header setting could be saved.',
                        };
                    }
                    conflicts += 1;
                    return undefined;
                };
                const reject_authority_mismatch = async (
                    observed: DurableFileAuthority,
                    turn?: AuthorityCommitTurn,
                ): Promise<ExcelHeaderCommitResult> => {
                    const current = attachment.authority();
                    const relation = compare_authority(observed, current);
                    if (relation === 'dominates') {
                        let granted = turn;
                        if (!granted) {
                            const requested = await attachment.request_commit_turn(token!);
                            if (requested.type === 'granted') granted = requested.turn;
                        }
                        if (granted) {
                            if (compare_authority(attachment.authority(), current) === 'equal') {
                                attachment.observe_advanced_authority(token!, granted, observed);
                            } else {
                                attachment.release_commit_turn(granted);
                            }
                        }
                    } else if (turn) {
                        attachment.release_commit_turn(turn);
                    }
                    const installed = attachment.authority();
                    if (
                        observed.projectionRevision > basis.projectionRevision
                        || installed.projectionRevision > basis.projectionRevision
                    ) recovery_required = true;
                    return {
                        type: 'rejected',
                        error: relation === 'dominates'
                            ? 'The durable workbook advanced during header finalization.'
                            : 'The durable workbook authority could not be reconciled safely.',
                    };
                };

                for (;;) {
                    if (!planning_is_current()) {
                        return stale();
                    }
                    const state_snapshot = await command.stateStore.read(entry.statePath);
                    if (!planning_is_current()) {
                        return stale();
                    }
                    const plan = plan_excel_override_state(
                        normalize_host_state(
                            state_snapshot.state,
                            command.planningInput.sheets,
                        ),
                        command.planningInput,
                        command.sheetIndex,
                        command.sheetName,
                        command.override,
                        {
                            clearHiddenRows: command.clearHiddenRows,
                            headerSourceRow: command.headerSourceRow,
                            targetInput: command.targetPlanningInput,
                            ...(command.hiddenRowChange === undefined
                                ? {}
                                : { hiddenRowChange: command.hiddenRowChange }),
                            ...(command.appendSchemaFingerprint === undefined
                                ? {}
                                : { appendSchemaFingerprint: command.appendSchemaFingerprint }),
                        },
                    );
                    if (!plan) {
                        return { type: 'rejected', error: 'The selected worksheet no longer matches this request.' };
                    }
                    if (plan.refusal !== undefined) {
                        return { type: 'rejected', error: plan.refusal };
                    }
                    if (!planning_is_current()) {
                        return stale();
                    }
                    const stage_basis = attachment.authority();
                    const stage = await stage_authority(
                        command.stateStore,
                        entry.statePath,
                        {
                            id: token.id,
                            kind: 'projection',
                            ordinal: token.ordinal,
                            expectedStateRevision: state_snapshot.revision,
                            expectedCommitSequence: stage_basis.commitSequence,
                            nextState: plan.state,
                        },
                    );
                    if (!planning_is_current()) {
                        return stale();
                    }
                    if (stage.type === 'conflict') {
                        const relation = compare_authority(stage.authority, attachment.authority());
                        if (relation !== 'equal') {
                            return await reject_authority_mismatch(stage.authority);
                        }
                        const rejected = retry_or_reject();
                        if (rejected) return rejected;
                        continue;
                    }
                    const requested = await attachment.request_commit_turn(token);
                    if (requested.type === 'rejected' || !planning_is_current()) {
                        if (requested.type === 'granted') attachment.release_commit_turn(requested.turn);
                        return stale();
                    }
                    const finalizationBasis = attachment.authority();
                    const descriptor = {
                        transactionId: token.id,
                        kind: 'projection' as const,
                        basis: finalizationBasis,
                        expectedStateRevision: state_snapshot.revision,
                        previousState: state_snapshot.state,
                        nextState: plan.state,
                    };
                    if (!planning_is_current()) {
                        attachment.release_commit_turn(requested.turn);
                        return stale();
                    }
                    attachment.start_finalization(requested.turn);
                    finalization_started = true;
                    let finalized: Awaited<ReturnType<typeof finalize_authority>>;
                    try {
                        finalized = await finalize_authority(
                            command.stateStore,
                            entry.statePath,
                            token.id,
                        );
                    } catch (error) {
                        let reconciled: FinalizationReconciliation;
                        try {
                            reconciled = await reconcile_finalization(
                                command.stateStore,
                                entry.statePath,
                                descriptor,
                            );
                        } catch {
                            attachment.release_commit_turn(requested.turn);
                            void discard_authority(command.stateStore, entry.statePath, token.id);
                            return indeterminate(
                                'The header setting may have been saved, but its final authority could not be inspected.',
                            );
                        }
                        if (reconciled.type === 'committed') {
                            finalized = {
                                type: 'finalized',
                                snapshot: reconciled.snapshot,
                                authority: reconciled.authority,
                            };
                        } else if (reconciled.type === 'advanced') {
                            attachment.observe_advanced_authority(
                                token,
                                requested.turn,
                                reconciled.authority,
                            );
                            return indeterminate(
                                'The header setting may have been saved before the durable workbook advanced.',
                            );
                        } else {
                            // Reconciliation proved the header was not written.
                            console.error('Excel header finalization failed', error instanceof Error ? error.name : typeof error);
                            attachment.release_commit_turn(requested.turn);
                            void discard_authority(command.stateStore, entry.statePath, token.id);
                            return { type: 'rejected', error: 'The header setting could not be saved.' };
                        }
                    }
                    if (finalized.type === 'conflict') {
                        const relation = compare_authority(
                            finalized.authority,
                            finalizationBasis,
                        );
                        if (relation !== 'equal') {
                            return await reject_authority_mismatch(
                                finalized.authority,
                                requested.turn,
                            );
                        }
                        attachment.release_commit_turn(requested.turn);
                        const newer = [...entry.states.entries()].some(([candidate, candidate_state]) => (
                            candidate.kind === 'projection'
                            && candidate.ordinal > token!.ordinal
                            && candidate_state.valid
                        ));
                        if (newer) {
                            const state = entry.states.get(token);
                            if (state) state.valid = false;
                            return { type: 'rejected', error: 'A newer header setting superseded this request.' };
                        }
                        const rejected = retry_or_reject();
                        if (rejected) return rejected;
                        continue;
                    }
                    established_change = plan.change;
                    let inspected;
                    try {
                        inspected = await command.stateStore.inspect_authority_transaction(
                            entry.statePath,
                            token.id,
                        );
                    } catch {
                        attachment.observe_advanced_authority(
                            token,
                            requested.turn,
                            finalized.authority,
                        );
                        return indeterminate(
                            'The header setting was saved, but the latest workbook authority could not be confirmed.',
                        );
                    }
                    const inspected_relation = compare_authority(
                        inspected.authority,
                        finalized.authority,
                    );
                    if (inspected_relation !== 'equal') {
                        attachment.observe_advanced_authority(
                            token,
                            requested.turn,
                            finalized.authority,
                        );
                        return indeterminate(
                            'The header setting was saved, but the latest workbook authority could not be confirmed.',
                        );
                    }
                    if (!physical_basis_is_current()) {
                        attachment.observe_advanced_authority(
                            token,
                            requested.turn,
                            finalized.authority,
                        );
                        return indeterminate(
                            'The header setting was saved against an older physical workbook basis.',
                        );
                    }
                    const current_after_confirmation = attachment.authority();
                    if (
                        compare_authority(
                            current_after_confirmation,
                            finalized.authority,
                        ) === 'dominates'
                    ) {
                        attachment.observe_advanced_authority(
                            token,
                            requested.turn,
                            current_after_confirmation,
                        );
                        return indeterminate(
                            'The header setting was saved before the durable workbook advanced.',
                        );
                    }
                    const authorityReceipt = attachment.finalize_authority_commit(
                        token,
                        requested.turn,
                        finalized,
                        finalizationBasis,
                    );
                    receipt = Object.freeze({
                        ...authorityReceipt,
                        requestId: command.requestId,
                        sheetIndex: command.sheetIndex,
                        sheetName: command.sheetName,
                        ...(command.worksheetId === undefined
                            ? {}
                            : { worksheetId: command.worksheetId }),
                        override: command.override,
                        originToken: command.originToken,
                        change: plan.change,
                    });
                    return { type: 'committed', receipt };
                }
            } catch (error) {
                if (token && entry.activeTurn?.token === token) {
                    attachment.release_commit_turn(entry.activeTurn);
                }
                // Every command ends in a result the panel can correlate: a
                // failure before finalization wrote nothing; one after it may
                // have, and recovery decides.
                // Storage errors can carry paths; say what failed, not why.
                console.error('Excel header commit failed', error instanceof Error ? error.name : typeof error);
                const message = 'The header setting could not be saved.';
                return finalization_started
                    ? indeterminate(message)
                    : { type: 'rejected', error: message };
            } finally {
                if (token) {
                    if (entry.states.has(token)) finish(entry, token);
                } else {
                    entry.operations -= 1;
                    cleanup(entry);
                }
                if (token) void discard_authority(command.stateStore, entry.statePath, token.id);
                if (receipt) {
                    for (const subscriber of [...entry.subscribers]) {
                        try {
                            void Promise.resolve(subscriber(receipt)).catch((error) => {
                                console.error('Failed to refresh an Excel header view', error);
                            });
                        } catch (error) {
                            console.error('Failed to refresh an Excel header view', error);
                        }
                    }
                } else if (recovery_required) {
                    dispatch_projection_recovery(entry);
                }
            }
        },

        subscribe_excel_headers(listener) {
            entry.subscribers.add(listener);
            return {
                dispose() {
                    entry.subscribers.delete(listener);
                    cleanup(entry);
                },
            };
        },

        apply_cell_highlights(command) {
            return execute_cell_highlight_command(command);
        },

        clear_all_cell_highlights(command) {
            return execute_cell_highlight_command(command);
        },

        subscribe_cell_highlights(listener) {
            entry.cellHighlightSubscribers.add(listener);
            return {
                dispose() {
                    entry.cellHighlightSubscribers.delete(listener);
                    cleanup(entry);
                },
            };
        },

        subscribe_refresh(listener, factory) {
            ensure_refresh_watcher(entry, factory);
            const subscriber: RefreshSubscriberState = {
                listener,
                requests: new Set(),
                disposed: false,
                postSaveReservations: 0,
            };
            entry.refreshSubscribers.add(subscriber);

            const release_reservation = (flush: boolean): void => {
                if (subscriber.postSaveReservations === 0) return;
                subscriber.postSaveReservations -= 1;
                entry.refreshReservations -= 1;
                if (flush && entry.refreshReservations === 0 && entry.pendingRefresh) {
                    schedule_pending_refresh(entry, entry.pendingRefresh);
                }
                cleanup(entry);
            };

            return {
                reserve_post_save() {
                    if (subscriber.disposed || !entry.refreshSubscribers.has(subscriber)) {
                        return { cancel() {} };
                    }
                    subscriber.postSaveReservations += 1;
                    entry.refreshReservations += 1;
                    let active = true;
                    return {
                        cancel() {
                            if (!active) return;
                            active = false;
                            release_reservation(true);
                        },
                    };
                },
                request(reason, saved_digest) {
                    if (subscriber.disposed || !entry.refreshSubscribers.has(subscriber)) {
                        return Promise.resolve({ type: 'disposed' });
                    }
                    // Consume this subscriber's checked-write reservation without
                    // flushing its watcher batch: postSave absorbs that revision.
                    release_reservation(false);
                    let resolve_request!: (result: FileRefreshRequestResult) => void;
                    let reject_request!: (error: unknown) => void;
                    const result = new Promise<FileRefreshRequestResult>((resolve, reject) => {
                        resolve_request = resolve;
                        reject_request = reject;
                    });
                    let active = true;
                    const release_request = (): boolean => {
                        if (!active) return false;
                        active = false;
                        subscriber.requests.delete(request_state);
                        entry.refreshRequests -= 1;
                        cleanup(entry);
                        return true;
                    };
                    const request_state: RefreshRequestState = {
                        dispose() {
                            if (release_request()) resolve_request({ type: 'disposed' });
                        },
                    };
                    subscriber.requests.add(request_state);
                    entry.refreshRequests += 1;
                    try {
                        const revision = ++entry.refreshRevision;
                        entry.pendingRefresh = undefined;
                        const dispatched = dispatch_refresh(
                            entry,
                            revision,
                            reason,
                            'high',
                            subscriber,
                            saved_digest,
                        );
                        void Promise.resolve(dispatched.completion).then(
                            () => {
                                if (release_request()) {
                                    resolve_request({
                                        type: 'completed',
                                        event: dispatched.event,
                                    });
                                }
                            },
                            (error: unknown) => {
                                if (release_request()) reject_request(error);
                            },
                        );
                    } catch (error) {
                        if (release_request()) reject_request(error);
                    }
                    return result;
                },
                dispose() {
                    if (subscriber.disposed) return;
                    subscriber.disposed = true;
                    entry.refreshSubscribers.delete(subscriber);
                    while (subscriber.postSaveReservations > 0) {
                        release_reservation(true);
                    }
                    for (const request of [...subscriber.requests]) request.dispose();
                    cleanup(entry);
                },
            };
        },

        mark_warning_seen(key) {
            if (entry.warnedKeys.has(key)) return false;
            entry.warnedKeys.add(key);
            return true;
        },

        save_revision: () => entry.saveRevision,

        bump_save_revision: () => {
            entry.saveRevision += 1;
            return entry.saveRevision;
        },

        async write_undigested(write) {
            while (entry.digestCommit !== undefined) await entry.digestCommit;
            const written = write();
            entry.undigestedWrites.add(written);
            try {
                await written;
            } finally {
                entry.undigestedWrites.delete(written);
            }
        },

        async commit_digest(check, commit) {
            const is_busy = () => entry.digestCommit !== undefined || entry.undigestedWrites.size > 0;
            do {
                while (is_busy()) await Promise.allSettled([entry.digestCommit, ...entry.undigestedWrites]);
                await check();
            } while (is_busy());
            let end!: () => void;
            entry.digestCommit = new Promise((resolve) => { end = resolve; });
            try {
                await commit();
            } finally {
                entry.digestCommit = undefined;
                end();
            }
        },

        digest_commit: () => entry.digestCommit,

        note_digest(digest, fileRevision) {
            entry.digestNoted = { digest, fileRevision };
        },

        authority_is_of: (file_revision) => entry.digestNoted?.fileRevision === file_revision
            && entry.digestNoted.digest === entry.authority.physicalDigest,

        another_file_noted: (file_revision) => entry.digestNoted !== undefined
            && entry.digestNoted.fileRevision !== file_revision,

        may_defer_digest() {
            if (entry.attachments > 1) return false;
            entry.digestNoted = undefined;
            return true;
        },

        dispose() {
            if (disposed) return;
            disposed = true;
            entry.attachments = Math.max(0, entry.attachments - 1);
            cleanup(entry);
        },
    };
    return attachment;
}

export function file_coordinator_registry_size(): number {
    return entries.size;
}
