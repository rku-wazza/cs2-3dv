/* tslint:disable */
/* eslint-disable */

/**
 * Binary parser output for the worker: the `Replay` as MessagePack bytes and
 * the voice blob (`CLV2` layout). Getters clone because `Vec<u8>` becomes a
 * copied `Uint8Array` in JS.
 */
export class ParseOutputBin {
    private constructor();
    free(): void;
    [Symbol.dispose](): void;
    /**
     * `Replay` serialized as MessagePack (named maps), consumed by
     * `decodeMsgpack` in the app.
     */
    readonly replay: Uint8Array;
    /**
     * Voice blob in the `CLV2` layout. Empty when the demo has no voice.
     */
    readonly voice: Uint8Array;
}

/**
 * Initializes readable panic hooks in the browser console. Idempotent.
 */
export function init(): void;

/**
 * Worker entry point: parses the `.dem` bytes and returns the MessagePack
 * `Replay` plus the voice blob. Throws an error string on failure.
 */
export function parse_demo_bin(bytes: Uint8Array, frame_rate: number, on_progress?: Function | null): ParseOutputBin;

export type InitInput = RequestInfo | URL | Response | BufferSource | WebAssembly.Module;

export interface InitOutput {
    readonly memory: WebAssembly.Memory;
    readonly __wbg_parseoutputbin_free: (a: number, b: number) => void;
    readonly parse_demo_bin: (a: number, b: number, c: number, d: number) => [number, number, number];
    readonly parseoutputbin_replay: (a: number) => [number, number];
    readonly parseoutputbin_voice: (a: number) => [number, number];
    readonly init: () => void;
    readonly __wbindgen_exn_store: (a: number) => void;
    readonly __externref_table_alloc: () => number;
    readonly __wbindgen_externrefs: WebAssembly.Table;
    readonly __wbindgen_free: (a: number, b: number, c: number) => void;
    readonly __wbindgen_malloc: (a: number, b: number) => number;
    readonly __wbindgen_realloc: (a: number, b: number, c: number, d: number) => number;
    readonly __externref_table_dealloc: (a: number) => void;
    readonly __wbindgen_start: () => void;
}

export type SyncInitInput = BufferSource | WebAssembly.Module;

/**
 * Instantiates the given `module`, which can either be bytes or
 * a precompiled `WebAssembly.Module`.
 *
 * @param {{ module: SyncInitInput }} module - Passing `SyncInitInput` directly is deprecated.
 *
 * @returns {InitOutput}
 */
export function initSync(module: { module: SyncInitInput } | SyncInitInput): InitOutput;

/**
 * If `module_or_path` is {RequestInfo} or {URL}, makes a request and
 * for everything else, calls `WebAssembly.instantiate` directly.
 *
 * @param {{ module_or_path: InitInput | Promise<InitInput> }} module_or_path - Passing `InitInput` directly is deprecated.
 *
 * @returns {Promise<InitOutput>}
 */
export default function __wbg_init (module_or_path?: { module_or_path: InitInput | Promise<InitInput> } | InitInput | Promise<InitInput>): Promise<InitOutput>;
