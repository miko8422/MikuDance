/**
 * Canonical Lark boundary for the Runtime API.
 *
 * New Lark ingress and output code should depend on this adapter. The legacy
 * event-dispatcher implementation remains available for the old product shell,
 * but it is no longer part of the ManagerBot runtime path.
 */
export * from '../../runtime/lark-adapter.js';
