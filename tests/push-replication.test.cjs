// Push replication around a reconnection: the sequences of a response saved offline and pushed once the device is
// back online. The SDK classes run with a real PouchDB (fake-indexeddb); the "server" is a second local database.
// Run: npm test (compiles src to tests/build, then node --test).
require("fake-indexeddb/auto");
const test = require("node:test");
const assert = require("node:assert/strict");

// browser globals the SDK reads
const events = new EventTarget();
let online = true;
globalThis.window = globalThis;
globalThis.self = globalThis;
globalThis.addEventListener = events.addEventListener.bind(events);
globalThis.removeEventListener = events.removeEventListener.bind(events);
Object.defineProperty(globalThis.navigator, "onLine", { get: () => online, configurable: true });
const goOffline = () => { online = false; events.dispatchEvent(new Event("offline")); };
const goOnline = () => { online = true; events.dispatchEvent(new Event("online")); };

const PouchDB = require("pouchdb-browser").default ?? require("pouchdb-browser");
const { Subject } = require("rxjs");
const { C8oFullSyncCbl } = require("./build/c8oFullSync");
const { C8oManagerDatabase } = require("./build/c8oManagerDatabase");
const { C8oManagerNetwork } = require("./build/c8oManagerNetwork");
const { C8oNetworkStatus } = require("./build/c8oNetworkStatus");
const { C8oFullSyncDatabase } = require("./build/fullSyncDatabase");
const { FullSyncReplication } = require("./build/fullSyncReplication");
const { FullSyncRequestable } = require("./build/fullSyncRequestable");
const { C8oResponseJsonListener } = require("./build/c8oResponse");
const { Semaphore } = require("./build/c8oUtilsCore");

C8oManagerNetwork.reachableRetryMin = 50;
C8oManagerNetwork.reachableRetryMax = 200;

const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(condition, ms, what) {
    const end = Date.now() + ms;
    while (!(await condition())) {
        if (Date.now() > end) {
            throw new Error("timed out waiting for " + what);
        }
        await tick(5);
    }
}

let count = 0;
/** One application: its c8o, its network manager, one local database with one response and its server copy. */
async function setup() {
    const n = ++count;
    const user = { name: "user" + n, authenticated: true };
    const c8o = {
        reachable: true,
        resetBase: false,
        subscriber_network: new Subject(),
        session: { user, status: 1, mutexCheckSession: new Semaphore(1) },
        // the session restarts the user's replications after it checked the user, a moment after Reachable
        restartDelay: null,
        // one entry per endpoint check (logTest), in call order: what that check waits for before it answers
        logTestHooks: [],
    };
    const log = {
        _trace() {}, _debug() {}, _warn() {}, _error() {}, debug() {}, warn() {}, error() {}, trace() {},
        logTest: async () => {
            if (!c8o.reachable || !online) {
                throw new Error("unreachable");
            }
            const hook = c8o.logTestHooks.shift();
            if (hook) {
                await hook();
            }
            return true;
        },
    };
    c8o.log = log;
    c8o.c8oLogger = log;
    c8o.database = new C8oManagerDatabase(c8o);
    c8o.session.doAuthReachable = () => {
        if (c8o.restartDelay != null) {
            setTimeout(() => c8o.database.restartReplications(user.name), c8o.restartDelay);
        }
    };
    c8o.network = new C8oManagerNetwork(c8o);
    online = true;
    await c8o.network.init();

    const db = Object.create(C8oFullSyncDatabase.prototype);
    Object.assign(db, {
        c8o,
        databaseName: user.name + "_responses",
        remotedatabaseName: "responses",
        c8oFullSyncDatabaseUrl: "server_responses_" + n,
        database: new PouchDB("device_responses_" + n),
        pullFullSyncReplication: new FullSyncReplication(true),
        pushFullSyncReplication: new FullSyncReplication(false),
        syncFullSyncReplication: new FullSyncReplication(),
        manual_canceled: false,
        remotePouchHeader: {},
        to_cancel: [],
    });
    await db.database.put({ _id: "response1", answer: "offline answer" });
    // a push reads the ids of both databases before its checkpoint: on a device that takes a moment, the window in
    // which the application saw its push canceled (database and server read, no checkpoint)
    const deviceId = db.database.id.bind(db.database);
    db.database.id = async () => { await tick(50); return deviceId(); };
    const fullSync = Object.create(C8oFullSyncCbl.prototype);
    fullSync.c8o = c8o;
    fullSync.getOrCreateFullSyncDatabase = async () => db;
    const server = new PouchDB(db.c8oFullSyncDatabaseUrl);

    const push = (parameters) => {
        const call = { settled: false, ok: false, error: null };
        call.promise = FullSyncRequestable.REPLICATE_PUSH
            .handleFullSyncRequest(fullSync, "responses", parameters, new C8oResponseJsonListener(() => {}))
            .then((answer) => { call.settled = true; call.ok = answer?.ok === true; },
                (error) => { call.settled = true; call.error = String(error); });
        return call;
    };
    const onServer = () => server.get("response1").then(() => true, () => false);
    return { c8o, db, push, onServer };
}

/** A push answered ok must mean the response is on the server. */
async function settledCall(call, onServer, ms) {
    await until(() => call.settled, ms, "the push to answer");
    if (call.ok) {
        assert.equal(await onServer(), true, "the push answered ok but the response is not on the server");
    }
}

test("a cancel sent offline is not replayed over the push started after the reconnection", async () => {
    const { c8o, db, push, onServer } = await setup();
    goOffline();
    assert.equal(c8o.network.status, C8oNetworkStatus.Offline);
    // the form page is left offline: it cancels its push
    push({ cancel: true });
    await tick(10);
    // back online: the session restarts the replications stopped by the network as soon as the endpoint answers,
    // and the completion page pushes the responses kept on the device. As measured in the application, the check
    // made before the restarted request (logTest) answers after the completion page's push has started.
    c8o.restartDelay = 0;
    const pushStarted = () => until(() => db.pushFullSyncReplication.replication != null, 300, "a push").catch(() => {});
    c8o.logTestHooks = [null, pushStarted];
    goOnline();
    await until(() => c8o.network.status == C8oNetworkStatus.Reachable, 1000, "Reachable");
    await tick(1);
    const call = push({ retry: true, doc_ids: ["response1"] });
    await settledCall(call, onServer, 5000);
    assert.equal(call.ok, true, "the push should answer ok: " + call.error);
    assert.equal(await onServer(), true);
});

test("a push waiting for the network starts when the endpoint answers again, without another online event", async () => {
    const { c8o, push, onServer } = await setup();
    c8o.restartDelay = 0;
    goOffline();
    // the first check after the reconnection fails (the network is not usable yet)
    c8o.reachable = false;
    goOnline();
    await until(() => c8o.network.status == C8oNetworkStatus.NotReachable, 1000, "NotReachable");
    const call = push({ retry: true, doc_ids: ["response1"] });
    await tick(20);
    c8o.reachable = true;
    await settledCall(call, onServer, 3000);
    assert.equal(call.ok, true, "the push should answer ok: " + call.error);
    assert.equal(await onServer(), true);
});

test("a push stopped by the network does not answer ok, and is restarted until the server has the response", async () => {
    const { c8o, db, push, onServer } = await setup();
    c8o.restartDelay = 0;
    const call = push({ retry: true, doc_ids: ["response1"] });
    await until(() => db.pushFullSyncReplication.replication != null, 1000, "the push to start");
    goOffline();
    await tick(100);
    assert.equal(call.ok, false, "a push stopped before its end answered ok");
    assert.equal(await onServer(), false);
    goOnline();
    await settledCall(call, onServer, 3000);
    assert.equal(call.ok, true, "the restarted push should answer ok: " + call.error);
    assert.equal(await onServer(), true);
});

test("a push canceled on request ends in an error, not ok", async () => {
    const { db, push, onServer } = await setup();
    const call = push({ retry: true, doc_ids: ["response1"] });
    await until(() => db.pushFullSyncReplication.replication != null, 1000, "the push to start");
    const cancel = push({ cancel: true });
    await until(() => cancel.settled, 1000, "the cancel to answer");
    assert.equal(cancel.ok, true, "the cancel itself answers ok");
    await settledCall(call, onServer, 3000);
    assert.equal(call.ok, false, "a canceled push answered ok");
    assert.equal(call.error, "CANCELLED");
});

test("with zone.js, the next endpoint check is armed outside the application zone and runs back in it", async () => {
    const { c8o } = await setup();
    // a minimal zone.js: Angular waits for the timers of its zone, so a check repeated while the endpoint is down must
    // not keep that zone busy (an application never stable, a waitForAsync test that never ends)
    const ran = [];
    const zoneOf = (name) => ({ name, run(fn) { const previous = globalThis.Zone.current; globalThis.Zone.current = this; ran.push(name); try { return fn(); } finally { globalThis.Zone.current = previous; } } });
    const root = zoneOf("root"), app = zoneOf("app");
    globalThis.Zone = { root, current: app };
    const timers = [];
    const realSetTimeout = globalThis.setTimeout;
    globalThis.setTimeout = function (fn, ms, ...rest) { timers.push({ zone: globalThis.Zone?.current?.name, ms }); return realSetTimeout(fn, ms, ...rest); };
    try {
        c8o.reachable = false;
        goOffline();
        goOnline();
        await until(() => c8o.network.status == C8oNetworkStatus.NotReachable, 1000, "NotReachable");
        await until(() => timers.some((t) => t.ms === C8oManagerNetwork.reachableRetryMin), 1000, "the next check to be armed");
        const retry = timers.find((t) => t.ms === C8oManagerNetwork.reachableRetryMin);
        assert.equal(retry.zone, "root", "the next check was armed in the application zone");
        c8o.reachable = true;
        await until(() => c8o.network.status == C8oNetworkStatus.Reachable, 2000, "Reachable");
        assert.ok(ran.includes("app"), "the check did not run back in the application zone");
    } finally {
        globalThis.setTimeout = realSetTimeout;
        delete globalThis.Zone;
    }
});
