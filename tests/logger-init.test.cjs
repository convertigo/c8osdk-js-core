// Messages logged before the end of the initialization: logRemoteInit reads them once, sends those for the server
// (REMOTE_LOG_LIMIT at most) and must always end. Run: npm test.
const test = require("node:test");
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");

const LIMIT = 100;
const run = (body) => `
globalThis.window = globalThis;
globalThis.self = globalThis;
globalThis.addEventListener = () => {};
const { C8oLogger } = require(${JSON.stringify(require.resolve("./build/c8oLogger"))});
const { C8oLogLevel } = require(${JSON.stringify(require.resolve("./build/c8oLogLevel"))});
(async () => {
    const printed = [];
    const requests = [];
    for (const verb of ["log", "debug", "info", "warn", "error"]) {
        console[verb] = (text) => String(text).includes(") [") && printed.push(text);
    }
    const c8o = {
        logRemote: true, logC8o: true, logLevelLocal: C8oLogLevel.DEBUG, deviceUUID: Promise.resolve("uuid"),
        endpointProject: "Sample", buildServicesUrl: (name) => name,
        httpInterface: { handleRequest: (url, parameters) => { requests.push(JSON.parse(parameters.logs)); return new Promise(() => {}); } }
    };
    const logger = new C8oLogger(c8o, true);
    await logger.pInit;
    ${body}
    await logger.logRemoteInit();
    await new Promise((resolve) => setTimeout(resolve, 20));
    process.stdout.write(JSON.stringify({ sent: (requests[0] || []).map((log) => log.msg), printed: printed.length, left: logger.pending_remoteLogs.count(),
        leftLevels: logger.pending_remoteLogsLevel.count(), initDone: logger.initDone }));
    process.exit();
})();`;

// a loop that does not end blocks its whole process: each case has its own, stopped after ten seconds
function init(body) {
    const child = spawnSync(process.execPath, ["-e", run(body)], { timeout: 10000, encoding: "utf8" });
    assert.equal(child.error?.code, undefined, "logRemoteInit does not end");
    assert.equal(child.status, 0, child.stderr);
    return JSON.parse(child.stdout);
}

const remoteLevel = `logger.remoteLogLevel = C8oLogLevel.WARN;`;

test("every pending message is sent when the server takes them all", () => {
    const result = init(`for (let i = 0; i < 3; i++) { logger.debug("m" + i); }`);
    assert.deepEqual(result.sent, ["m0", "m1", "m2"]);
    assert.equal(result.printed, 3);
    assert.equal(result.left, 0);
    assert.equal(result.initDone, true);
});

test("messages for the console only are mixed with messages for the server", () => {
    const result = init(`logger.debug("local 1"); logger.warn("sent 1"); logger.debug("local 2"); logger.error("sent 2"); logger.info("local 3"); ${remoteLevel}`);
    assert.deepEqual(result.sent, ["sent 1", "sent 2"]);
    assert.equal(result.printed, 5);
    assert.equal(result.left, 0);
    assert.equal(result.leftLevels, 0);
});

test("no pending message is for the server", () => {
    for (const reason of [remoteLevel, `c8o.logRemote = false;`]) {
        const result = init(`for (let i = 0; i < 5; i++) { logger.debug("local " + i); } ${reason}`);
        assert.deepEqual(result.sent, []);
        assert.equal(result.printed, 5);
        assert.equal(result.left, 0);
    }
});

test("no message is pending", () => {
    assert.deepEqual(init("").sent, []);
});

test("the limit counts the messages sent, not the messages read", () => {
    const result = init(`for (let i = 0; i < ${LIMIT + 20}; i++) { logger.debug("local " + i); logger.warn("sent " + i); } ${remoteLevel}`);
    assert.equal(result.sent.length, LIMIT);
    assert.equal(result.sent[LIMIT - 1], "sent " + (LIMIT - 1));
    assert.equal(result.left, 40);
    assert.equal(result.leftLevels, 40);
});

test("the limit is reached exactly as before when all messages are for the server", () => {
    const result = init(`for (let i = 0; i < ${LIMIT + 30}; i++) { logger.debug("m" + i); }`);
    assert.equal(result.sent.length, LIMIT);
    assert.equal(result.left, 30);
});
