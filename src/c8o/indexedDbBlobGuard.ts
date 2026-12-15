/**
 * WebKit with non-persistent website data (Safari private browsing, a WebKit view without a data store) refuses Blob
 * values in IndexedDB: a put of a Blob fails with "Error preparing Blob/File data to be stored in object store". When
 * requests made earlier in the same transaction are still pending, WebKit reports that failure first and never answers
 * them: the transaction neither completes nor aborts.
 *
 * PouchDB's idb adapter opens a database with such a transaction (meta document get, document count, then a Blob put
 * to detect Blob support), so the open never ends and every call on the database waits forever.
 *
 * The probe below tells whether Blobs are refused, with a Blob put alone in its transaction (that one fails cleanly).
 * When they are, the guard makes PouchDB's detection put throw at once: PouchDB then takes Blobs as unsupported and
 * stores attachments as base64, and the open completes.
 */

const PROBE_DATABASE = "_c8o_blob_probe";
const PROBE_TIMEOUT = 3000;
/** The store PouchDB's idb adapter writes a Blob into to detect Blob support. */
const POUCHDB_DETECT_BLOB_STORE = "detect-blob-support";

let blobProbe: Promise<boolean> = null;
let guardInstalled = false;

/**
 * Resolves to false when this browser's IndexedDB refuses Blob values, true otherwise (also when it cannot tell, or
 * when there is no IndexedDB at all). The probe runs once per page.
 */
export function indexedDbStoresBlobs(): Promise<boolean> {
    if (blobProbe == null) {
        blobProbe = probeBlobStorage();
    }
    return blobProbe;
}

function probeBlobStorage(): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
        let settled = false;
        const done = (stores: boolean) => {
            if (!settled) {
                settled = true;
                resolve(stores);
            }
        };
        let idb: IDBFactory;
        try {
            idb = typeof indexedDB !== "undefined" ? indexedDB : null;
        } catch (e) {
            // Firefox throws a SecurityError when cookies are not allowed: PouchDB reports that itself
            idb = null;
        }
        if (idb == null || typeof Blob === "undefined") {
            return done(true);
        }
        const timer = setTimeout(() => done(true), PROBE_TIMEOUT);
        const finish = (stores: boolean, db?: IDBDatabase) => {
            clearTimeout(timer);
            try {
                if (db) {
                    db.close();
                }
                idb.deleteDatabase(PROBE_DATABASE);
            } catch (e) {
                // nothing to clean
            }
            done(stores);
        };
        try {
            const open = idb.open(PROBE_DATABASE, 1);
            open.onupgradeneeded = () => {
                open.result.createObjectStore("probe");
            };
            // no database at all: PouchDB reports that error itself
            open.onerror = () => finish(true);
            open.onblocked = () => finish(true);
            open.onsuccess = () => {
                const db = open.result;
                let stores = true;
                try {
                    const txn = db.transaction(["probe"], "readwrite");
                    const req = txn.objectStore("probe").put(new Blob([""]), "key");
                    req.onerror = (event) => {
                        stores = false;
                        event.preventDefault();
                        event.stopPropagation();
                    };
                    txn.oncomplete = () => finish(stores, db);
                    txn.onabort = () => finish(false, db);
                } catch (e) {
                    finish(false, db);
                }
            };
        } catch (e) {
            finish(true);
        }
    });
}

/**
 * Makes PouchDB's Blob-support detection fail at once instead of hanging the open of the database. To call only when
 * indexedDbStoresBlobs() resolved to false: only PouchDB's detection put is changed, in this global scope (main thread).
 */
export function guardPouchDbBlobDetection(): void {
    if (guardInstalled || typeof IDBObjectStore === "undefined") {
        return;
    }
    guardInstalled = true;
    const put = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (value: any, key?: IDBValidKey): IDBRequest<IDBValidKey> {
        if (this.name === POUCHDB_DETECT_BLOB_STORE && typeof Blob !== "undefined" && value instanceof Blob) {
            throw new DOMException("This browser does not store Blob values in IndexedDB", "DataCloneError");
        }
        return put.apply(this, arguments as any);
    };
}
