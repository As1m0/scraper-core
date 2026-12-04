const assert = require('assert');
const os = require('os');
const path = require('path');
const fs = require('fs');
const { isProxyError, shouldRestartBrowser, isChildSpawnFailure } = require('./errorClassification');
// proxyPool seeds itself from the cwd file at require time; a previous run's file would leak into these asserts
fs.rmSync(path.join(process.cwd(), 'proxy-quarantine.json'), { force: true });
const proxyQuarantine = require('./proxyQuarantine');
const proxyPool = require('./proxyPool');

// proxyQuarantine: save/load round trip (what seeds proxyPool's in-memory
// list on the next process boot in the same directory)
const tmpFile = path.join(os.tmpdir(), `proxy-quarantine-test-${process.pid}.json`);
assert.strictEqual(proxyQuarantine.load(tmpFile).size, 0, 'load must return an empty Map when the file does not exist');
const future = Date.now() + 60000;
proxyQuarantine.save(new Map([['1.2.3.4', future], ['5|5.6.7.8', Date.now() - 1]]), tmpFile);
assert.deepStrictEqual([...proxyQuarantine.load(tmpFile)], [['1.2.3.4', future]], 'load must return unexpired entries and drop expired ones');
fs.writeFileSync(tmpFile, JSON.stringify(['1.2.3.4']));
assert.strictEqual(proxyQuarantine.load(tmpFile).size, 0, 'a pre-TTL array file must be ignored, not trusted forever');
fs.unlinkSync(tmpFile);

// errorClassification
assert.strictEqual(isProxyError(new Error('net::ERR_TUNNEL_CONNECTION_FAILED')), true);
assert.strictEqual(isProxyError(new Error('Some unrelated failure')), false);
assert.strictEqual(isChildSpawnFailure(Object.assign(new Error('spawn /tmp/chromium EAGAIN'), { code: 'EAGAIN', syscall: 'spawn /tmp/chromium' })), true,
    'a Chromium that never started must not end the run');
assert.strictEqual(isChildSpawnFailure(new TypeError('x is undefined')), false, 'real bugs stay fatal');
assert.strictEqual(isChildSpawnFailure(Object.assign(new Error('read ECONNRESET'), { syscall: 'read' })), false);
assert.strictEqual(isProxyError(new Error('Unknown stock status'), ['Unknown stock status']), true);
assert.strictEqual(shouldRestartBrowser(new Error('Target closed')), true);
assert.strictEqual(shouldRestartBrowser(new Error('fine')), false);

// proxyPool: rotation avoids immediate repeats, quarantine removes a proxy from rotation
const proxies = ['p1', 'p2', 'p3'];
const seen = new Set();
for (let i = 0; i < 10; i++) {
    seen.add(proxyPool.getRandomProxy(proxies));
}
assert.ok(seen.size > 1, 'expected getRandomProxy to rotate across proxies');

proxyPool.quarantine('p1');
assert.strictEqual(proxyPool.isFailed('p1'), true);
for (let i = 0; i < 10; i++) {
    assert.notStrictEqual(proxyPool.getRandomProxy(proxies), 'p1', 'quarantined proxy must not be selected');
}

// proxyPool: connection quarantine is global and expires; a bot block is scoped to its shop
const realNow = Date.now;
const at = (ms) => { Date.now = () => realNow() + ms; };
proxyPool.quarantine('t1');
assert.strictEqual(proxyPool.isFailed('t1', 5), true, 'a connection quarantine applies to every shop');
at(16 * 60 * 1000);
assert.strictEqual(proxyPool.isFailed('t1', 5), false, 'a connection quarantine must expire after ~15 min');
Date.now = realNow;

proxyPool.quarantine('b1', undefined, { shopId: 5, blocked: true });
assert.strictEqual(proxyPool.isFailed('b1', 5), true, 'a bot block applies to the shop that blocked it');
assert.strictEqual(proxyPool.isFailed('b1', 1), false, 'a bot block must not remove the proxy for other shops');
at(5 * 60 * 60 * 1000);
assert.strictEqual(proxyPool.isFailed('b1', 5), true, 'a bot block must outlast a run');
at(6 * 60 * 60 * 1000 + 1);
assert.strictEqual(proxyPool.isFailed('b1', 5), false, 'a bot block must expire after ~6 h');
Date.now = realNow;

// exhausting shop 5's pool resets only what blocks shop 5
proxyPool.quarantine('x1', undefined, { shopId: 5, blocked: true });
proxyPool.quarantine('x2', undefined, { shopId: 5, blocked: true });
proxyPool.quarantine('x1', undefined, { shopId: 1, blocked: true });
assert.ok(['x1', 'x2'].includes(proxyPool.getRandomProxy(['x1', 'x2'], undefined, 5)), 'an exhausted pool must reset for that shop');
assert.strictEqual(proxyPool.isFailed('x1', 5), false);
assert.strictEqual(proxyPool.isFailed('x1', 1), true, "resetting shop 5 must not clear shop 1's block");
assert.strictEqual(proxyPool.getRandomProxy(['x1', 'x2'], undefined, 1), 'x2', 'shop 1 must still skip its blocked proxy');

// proxyPool: a repeat timeout on the same shop, after the first quarantine expired, is that shop refusing the IP
const MIN = 60 * 1000;
proxyPool.quarantine('r1', undefined, { shopId: 6 });
assert.strictEqual(proxyPool.isFailed('r1', 1), true, 'a first timeout stays a 15 min global quarantine');
at(20 * MIN);
assert.strictEqual(proxyPool.isFailed('r1', 6), false);
proxyPool.quarantine('r1', undefined, { shopId: 6 });
assert.strictEqual(proxyPool.isFailed('r1', 6), true, 'a repeat timeout on the same shop must escalate');
assert.strictEqual(proxyPool.isFailed('r1', 1), false, 'an escalated block applies to that shop only');
at(20 * MIN + 5 * 60 * MIN);
assert.strictEqual(proxyPool.isFailed('r1', 6), true, 'an escalated block must last ~6 h');
Date.now = realNow;

proxyPool.quarantine('r2', undefined, { shopId: 6 });
proxyPool.quarantine('r2', undefined, { shopId: 6 });
at(16 * MIN);
assert.strictEqual(proxyPool.isFailed('r2', 6), false, 'one failure reported twice must not escalate');
Date.now = realNow;

// ...and a repeat timeout on a different shop is the proxy itself being dead: 6 h, every shop
const deadLogs = [];
proxyPool.quarantine('r3', undefined, { shopId: 6 });
at(20 * MIN);
proxyPool.quarantine('r3', (m) => deadLogs.push(m), { shopId: 1 });
at(20 * MIN + 5 * 60 * MIN);
assert.strictEqual(proxyPool.isFailed('r3', 6), true, 'a proxy timing out on two shops must be out for ~6 h');
assert.strictEqual(proxyPool.isFailed('r3', 2), true, 'a dead proxy must be out for every shop, not just the two it failed on');
assert.ok(/for 6h \(timeouts on 2 shops/.test(deadLogs[0]), 'a dead-proxy quarantine must say so in the log');
at(20 * MIN + 6 * 60 * MIN + 1);
assert.strictEqual(proxyPool.isFailed('r3', 2), false, 'a dead-proxy quarantine must expire after ~6 h');
Date.now = realNow;

proxyPool.quarantine('r5', undefined, { shopId: 6 });
at(61 * MIN);
proxyPool.quarantine('r5', undefined, { shopId: 1 });
at(61 * MIN + 16 * MIN);
assert.strictEqual(proxyPool.isFailed('r5', 2), false, 'timeouts on two shops more than 1 h apart must not escalate');
Date.now = realNow;

proxyPool.quarantine('r4', undefined, { shopId: 6 });
at(61 * MIN);
proxyPool.quarantine('r4', undefined, { shopId: 6 });
at(61 * MIN + 16 * MIN);
assert.strictEqual(proxyPool.isFailed('r4', 6), false, 'a repeat outside the 1 h window must not escalate');
Date.now = realNow;

const lastUsed = proxyPool.getLastUsedProxy();
assert.strictEqual(proxyPool.popLastUsed(), lastUsed, 'popLastUsed must return the most recently used proxy');

// BaseScraper: constructor defaults, per-repo overrides, quarantine hook
const { BaseScraper } = require('./baseScraper');
const logs = [];
class TestScraper extends BaseScraper {
    log(message, level = 'INFO') { logs.push(message); }
    onProxyQuarantined(proxy) { this.clearedProxy = proxy; }
}
const scraper = new TestScraper(1, {
    scraperName: 'Test',
    extraRestartPatterns: ['My custom failure'],
    minWaitMs: 100,
    maxWaitMs: 200,
});
assert.strictEqual(scraper.useProxy, true, 'useProxy must default to true');
assert.strictEqual(scraper.shouldRestartBrowser(new Error('Target closed')), true, 'shared restart patterns must apply');
assert.strictEqual(scraper.shouldRestartBrowser(new Error('My custom failure')), true, 'extraRestartPatterns must layer on top');
assert.strictEqual(scraper.shouldRestartBrowser(new Error('fine')), false);
const wait = scraper.getRandomWaitTime();
assert.ok(wait >= 100 && wait <= 200, 'getRandomWaitTime must respect constructor bounds');
scraper.currentProxy = 'p9';
scraper.quarantineCurrentProxy('test');
assert.strictEqual(proxyPool.isFailed('p9'), true, 'quarantineCurrentProxy must quarantine the current proxy');
assert.strictEqual(scraper.clearedProxy, 'p9', 'onProxyQuarantined hook must fire with the quarantined proxy');
scraper.currentProxy = 'p10';
scraper.quarantineCurrentProxy('cloudflare challenge detected: just a moment');
assert.strictEqual(proxyPool.isFailed('p10', 1), true, 'a challenge quarantine must block the scraper\'s own shop');
assert.strictEqual(proxyPool.isFailed('p10', 2), false, 'a challenge quarantine must not block other shops');
scraper.currentProxy = 'p11';
scraper.quarantineCurrentProxy('navigation/connection timeout');
assert.strictEqual(proxyPool.isFailed('p11', 2), true, 'a timeout quarantine must stay global');
// UA label: one session line per browser (with proxy country), and the label on quarantine lines
const { uaLabel } = require('./userAgents');
assert.strictEqual(uaLabel('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/121.0.0.0 Safari/537.36 Edg/121.0.0.0'), 'Edge121/Win', 'Edge UAs also say Chrome; Edge must win');
assert.strictEqual(uaLabel('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1'), 'Safari17/iOS', 'iOS UAs also say Mac OS X; iOS must win');
assert.strictEqual(uaLabel('Mozilla/5.0 (Linux; Android 11; SM-A125M) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/115.0.5790.170 Mobile Safari/537.36'), 'Chrome115/Android', 'Android UAs also say Linux; Android must win');
assert.strictEqual(uaLabel('Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:121.0) Gecko/20100101 Firefox/121.0'), 'Firefox121/Mac');
scraper.proxies = [{ proxy_address: '9.9.9.9', port: 1, country_code: 'HU' }];
scraper.currentProxy = '9.9.9.9:1';
logs.length = 0;
const pickedUa = scraper.pickUserAgent();
assert.ok(require('./userAgents').USER_AGENTS.includes(pickedUa), 'pickUserAgent must return a pooled UA');
assert.strictEqual(logs[0], `🧭 Session: shop 1, proxy 9.9.9.9:1 (HU), UA ${uaLabel(pickedUa)}`, 'one session line with shop, proxy, country and UA label');
scraper.currentProxy = 'p12';
scraper.quarantineCurrentProxy('cloudflare challenge detected: cloudflare');
assert.ok(logs.some(m => m.includes('p12') && m.endsWith(`[UA ${uaLabel(pickedUa)}]`)), 'a quarantine line must carry the session UA label');
scraper.currentProxy = 'p13';
scraper.quarantineCurrentProxy('browser launch timeout');
assert.ok(logs.some(m => m.includes('p13') && !m.includes('[UA')), 'a launch failure must not carry a stale UA label');
// isProxyError quarantines this scraper's proxy, not the pool's last pick (another shop's, 2026-12-03)
const otherShopPick = proxyPool.getRandomProxy(['p20'], () => {}, 6);
scraper.currentProxy = 'p14';
assert.strictEqual(scraper.isProxyError(new Error('net::ERR_TIMED_OUT at https://www.kifli.hu/')), true);
assert.strictEqual(proxyPool.isFailed('p14', 1), true, 'isProxyError must quarantine the scraper\'s own proxy');
assert.strictEqual(proxyPool.isFailed(otherShopPick, 6), false, 'isProxyError must not quarantine another shop\'s proxy');

scraper.requestStop('test stop');
assert.throws(() => scraper.throwIfStopRequested(), /test stop/, 'throwIfStopRequested must throw the stop reason');

// sendSummary: uses the injected sender; no-throw + warn when none injected
(async () => {
    let sent = null;
    const sender = new TestScraper(2, {
        scraperName: 'Sender',
        sendScrapeSummary: async (data) => { sent = data; return { success: true }; },
    });
    sender.summary = { getSummary: () => ({ ok: 1 }) };
    await sender.sendSummary();
    assert.deepStrictEqual(sent, { ok: 1 }, 'sendSummary must post summary via the injected function');

    const noSender = new TestScraper(3, { scraperName: 'NoSender' });
    noSender.summary = { getSummary: () => ({}) };
    await noSender.sendSummary(); // must not throw

    // init: uses the injected listProxies, builds host:port list, skips when useProxy is false
    const initScraper = new TestScraper(4, {
        scraperName: 'Init',
        listProxies: async () => [{ proxy_address: '1.1.1.1', port: 80 }, { bad: true }],
    });
    await initScraper.init();
    assert.deepStrictEqual(initScraper.proxyList, ['1.1.1.1:80'], 'init must build host:port list from valid entries');

    const noProxyScraper = new TestScraper(5, { scraperName: 'NoProxy', useProxy: false });
    await noProxyScraper.init(); // must not throw despite no listProxies injected
    assert.deepStrictEqual(noProxyScraper.proxyList, [], 'init with useProxy:false must skip the proxy fetch');

    // log/logPrefix: prefix override applies
    class PrefixScraper extends BaseScraper {
        logPrefix(level) { return `[X][${level}]`; }
    }
    const prefixLogs = [];
    const ps = new PrefixScraper(6, { scraperName: 'P' });
    ps.logCallback = (m) => prefixLogs.push(m);
    ps.log('hello');
    assert.strictEqual(prefixLogs[0], '[X][INFO] hello', 'log must use the logPrefix hook');

    // summaryEndpoint option wires the shared sendScrapeSummary
    const epScraper = new TestScraper(7, { scraperName: 'Ep', summaryEndpoint: '/scrapesummary/x' });
    assert.strictEqual(typeof epScraper.sendScrapeSummary, 'function', 'summaryEndpoint must produce a sender');
    assert.strictEqual(typeof epScraper.listProxies, 'function', 'listProxies must default to the shared implementation');

    // getBaseApiUrl: env override wins
    const { getBaseApiUrl } = require('./api');
    process.env.API_BASE_URL = 'http://example.test/api';
    assert.strictEqual(getBaseApiUrl(), 'http://example.test/api', 'API_BASE_URL env must override the default');
    delete process.env.API_BASE_URL;

    // listProxies: follows `next` across every page; PROXY_COUNTRIES becomes Webshare's country filter
    const { listProxies } = require('./api');
    const realFetch = globalThis.fetch;
    const requested = [];
    const json = (body) => new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
    globalThis.fetch = async (url) => {
        requested.push(String(url));
        return String(url).includes('page=2')
            ? json({ next: null, results: [{ proxy_address: '2.2.2.2', port: 2 }] })
            : json({ next: 'https://proxy.webshare.io/api/v2/proxy/list/?mode=direct&page=2&page_size=100', results: [{ proxy_address: '1.1.1.1', port: 1 }] });
    };
    process.env.PROXY_COUNTRIES = 'HU, AT';
    try {
        const listed = await listProxies();
        assert.deepStrictEqual(listed.map(p => p.proxy_address), ['1.1.1.1', '2.2.2.2'], 'listProxies must return every page, not just the first');
        assert.ok(requested[0].includes('country_code__in=HU%2CAT'), 'PROXY_COUNTRIES must become the country_code__in filter');
        delete process.env.PROXY_COUNTRIES;
        requested.length = 0;
        await listProxies();
        assert.ok(!requested[0].includes('country_code__in'), 'no filter when PROXY_COUNTRIES is unset');
    } finally {
        globalThis.fetch = realFetch;
        delete process.env.PROXY_COUNTRIES;
    }

    // openBrowserWithRecovery: retries the initial launch, quarantines on
    // timeout-like/proxy failures, falls back to no-proxy on the final attempt
    class RecoveryTestScraper extends BaseScraper {
        log() {} // silence
        constructor(shopId, options, launchScript) {
            super(shopId, options);
            this.launchScript = launchScript; // queue of 'ok' | Error
            this.launchAttempts = [];
        }
        async openBrowser(preferredProxy) {
            this.currentProxy = preferredProxy || 'rotated-proxy';
            this.launchAttempts.push({ preferredProxy, useProxy: this.useProxy });
            const outcome = this.launchScript.shift();
            if (outcome instanceof Error) throw outcome;
            this.activeBrowser = { close: async () => {}, connected: true };
            this.activePage = { isClosed: () => false, removeAllListeners: async () => {}, close: async () => {} };
            return { browser: this.activeBrowser, page: this.activePage };
        }
    }

    // first attempt succeeds: no retry, no sleep
    const rec1 = new RecoveryTestScraper(10, { scraperName: 'Rec1' }, ['ok']);
    const result1 = await rec1.openBrowserWithRecovery('p1', 3);
    assert.strictEqual(rec1.launchAttempts.length, 1, 'must not retry when the first attempt succeeds');
    assert.strictEqual(rec1.launchAttempts[0].preferredProxy, 'p1', 'must use the preferred proxy on the first attempt');
    assert.ok(result1.browser && result1.page, 'must return the browser/page pair');

    // timeout-like failure quarantines the proxy, then the retry succeeds
    const rec2 = new RecoveryTestScraper(11, { scraperName: 'Rec2' }, [new Error('Navigation timed out'), 'ok']);
    await rec2.openBrowserWithRecovery('p2', 2);
    assert.strictEqual(rec2.launchAttempts.length, 2, 'must retry once after a timeout-like failure');
    assert.strictEqual(proxyPool.isFailed('p2'), true, 'a timeout-like launch failure must quarantine the proxy');

    // all attempts fail except the final no-proxy fallback
    const rec3 = new RecoveryTestScraper(12, { scraperName: 'Rec3' }, [new Error('net::ERR_TUNNEL_CONNECTION_FAILED'), 'ok']);
    await rec3.openBrowserWithRecovery('p3', 2);
    assert.strictEqual(rec3.launchAttempts[1].preferredProxy, null, 'the final attempt must drop the preferred proxy');
    assert.strictEqual(rec3.useProxy, true, 'useProxy must be restored to true after the no-proxy fallback attempt');

    // every attempt fails: throws the last error
    const rec4 = new RecoveryTestScraper(13, { scraperName: 'Rec4' }, [new Error('boom 1'), new Error('boom 2')]);
    await assert.rejects(() => rec4.openBrowserWithRecovery('p4', 2), /boom 2/, 'must throw the last error once every attempt is exhausted');
    assert.strictEqual(rec4.launchAttempts.length, 2, 'must have attempted exactly maxAttempts times');

    // ScrapeSummaryBase: envelope + hooks drive getSummary/getTextSummary
    const { ScrapeSummaryBase } = require('./scrapeSummaryBase');
    class TestSummary extends ScrapeSummaryBase {
        resetCounters() {
            this.totalProductsProcessed = 0;
            this.totalProductsFailed = 0;
        }
        addProductResults(processed, failed) {
            this.totalProductsProcessed += processed;
            this.totalProductsFailed += failed;
        }
        getCounters() {
            return { total_products_processed: this.totalProductsProcessed, total_products_failed: this.totalProductsFailed };
        }
        getStatsLines() { return [`Products Processed: ${this.totalProductsProcessed}`]; }
        getIssueLines() { return [`Failed Products: ${this.totalProductsFailed}`]; }
    }
    const summary = new TestSummary('T', 1);
    summary.start();
    summary.addProductResults(10, 1);
    summary.addRetry();
    summary.addError('boom');
    summary.addNote('n');
    summary.end();
    const data = summary.getSummary();
    assert.strictEqual(data.scraper_name, 'T');
    assert.strictEqual(data.shop_id, 1);
    assert.strictEqual(data.total_products_processed, 10, 'getCounters fields must appear in getSummary');
    assert.strictEqual(data.total_retries, 1);
    assert.strictEqual(data.success_rate, '90.00', 'default successRateInputs must use products processed/failed');
    assert.strictEqual(data.errors.length, 1);
    assert.strictEqual(data.notes.length, 1);
    assert.deepStrictEqual(
        Object.keys(data).slice(0, 5),
        ['scraper_name', 'shop_id', 'start_time', 'end_time', 'duration_seconds'],
        'envelope fields must precede counters');
    const empty = new TestSummary('E', 2);
    assert.strictEqual(empty.calculateSuccessRate(), 0, 'zero processed must yield 0, not NaN');
    summary.duration = 3723;
    assert.strictEqual(summary.formatDuration(), '1h 2m 3s');
    const text = summary.getTextSummary();
    assert.ok(text.includes('  • Products Processed: 10'), 'stats hook lines must render');
    assert.ok(text.includes('  • Success Rate: 90.00%'), 'success rate must be appended to stats');
    assert.ok(text.includes('  • Failed Products: 1'), 'issue hook lines must render');
    assert.ok(text.includes('  • Total Retries: 1') && text.includes('  • Errors Logged: 1'), 'shared issue lines must be appended');

    // reset()/start() must zero counters/errors/notes/retries - scraper instances are
    // reused across cron ticks/HTTP triggers in some repos, so a second run() on the
    // same instance must not inherit the previous run's data (this was the bug: a
    // failed second run could report the first run's nonzero total_products_processed)
    const reused = new TestSummary('Reused', 3);
    reused.start();
    reused.addProductResults(10, 1);
    reused.addRetry();
    reused.addError('first run error');
    reused.addNote('first run note');
    reused.end();
    assert.strictEqual(reused.getSummary().total_products_processed, 10, 'first run must record its data');

    reused.start(); // simulates a second run() on the same reused instance
    assert.strictEqual(reused.totalProductsProcessed, 0, 'counters must reset on reuse');
    assert.strictEqual(reused.totalProductsFailed, 0, 'counters must reset on reuse');
    assert.strictEqual(reused.errors.length, 0, 'errors must reset on reuse');
    assert.strictEqual(reused.notes.length, 0, 'notes must reset on reuse');
    assert.strictEqual(reused.totalRetries, 0, 'retries must reset on reuse');
    assert.strictEqual(reused.endTime, null, 'endTime must reset on reuse');
    const secondRunData = reused.getSummary();
    assert.strictEqual(secondRunData.total_products_processed, 0, 'a failed second run must report 0, not the first run\'s count');

    // createScraperServer: /health is open, /run-scrapers requires the key
    const { createScraperServer } = require('./server');
    process.env.SCRAPER_INBOUND_KEY = 'test-key';
    process.env.NODE_ENV = 'production'; // avoid the localhost auth-bypass path
    delete process.env.RESTART_APP;

    const httpInstance = createScraperServer({
        port: 0,
        buildTasks: async () => [],
        shopToScraperKey: { 1: 'fake' },
    });
    await new Promise(resolve => httpInstance.server.once('listening', resolve));
    const httpPort = httpInstance.server.address().port;
    const base = `http://127.0.0.1:${httpPort}`;

    const healthRes = await fetch(`${base}/health`);
    assert.strictEqual(healthRes.status, 200, '/health must be open without auth');

    const unauthedRes = await fetch(`${base}/run-scrapers?run=fake`);
    assert.strictEqual(unauthedRes.status, 401, '/run-scrapers must reject a missing key');

    // runScrapers mutex: a second call while the first is in flight is skipped,
    // not run concurrently (2026-07-08 operational fix)
    let releaseGate;
    const gate = new Promise(resolve => { releaseGate = resolve; });
    let runCount = 0;
    const gatedScraper = {
        shopId: 1,
        requestStop() {},
        async run() { runCount++; await gate; return 'ok'; }
    };
    const mutexLogs = [];
    const firstRun = httpInstance.runScrapers([{ scraper: gatedScraper, name: 'Gated' }], 1, (m) => mutexLogs.push(m));
    await new Promise(resolve => setTimeout(resolve, 50));
    const secondLogs = [];
    await httpInstance.runScrapers([{ scraper: gatedScraper, name: 'Gated2' }], 1, (m) => secondLogs.push(m));
    assert.ok(secondLogs.some(m => m.includes('already in progress')), 'concurrent runScrapers call must be rejected by the mutex');
    releaseGate();
    await firstRun;
    assert.strictEqual(runCount, 1, 'exactly one task run must have started under the mutex');

    await new Promise(resolve => httpInstance.server.close(resolve));

    // Task timeout: requestStop() fires and the worker doesn't hang past the
    // stopped run settling (2026-07-08 operational fix)
    const timeoutInstance = createScraperServer({
        port: 0,
        buildTasks: async () => [],
        shopToScraperKey: { 1: 'fake' },
        taskTimeoutMs: 100,
    });
    await new Promise(resolve => timeoutInstance.server.once('listening', resolve));

    const hangingScraper = {
        shopId: 2,
        stopRequested: false,
        stopReason: null,
        requestStop(reason) { this.stopRequested = true; this.stopReason = reason; },
        async run() {
            while (!this.stopRequested) {
                await new Promise(resolve => setTimeout(resolve, 20));
            }
            throw new Error(this.stopReason);
        }
    };
    const timeoutLogs = [];
    await timeoutInstance.runScrapers([{ scraper: hangingScraper, name: 'Hanging' }], 1, (m) => timeoutLogs.push(m));
    assert.strictEqual(hangingScraper.stopRequested, true, 'requestStop must fire when a task exceeds taskTimeoutMs');
    assert.ok(timeoutLogs.some(m => m.includes('Task timeout after')), 'timeout must be logged');

    await new Promise(resolve => timeoutInstance.server.close(resolve));

    // closeBrowserHard: whatever close() does, the browser process must not outlive it (a real child process
    // stands in for Chromium; core never requires puppeteer)
    const { closeBrowserHard } = require('./baseScraper');
    const { spawn } = require('child_process');
    const exited = (proc) => new Promise(resolve => proc.exitCode !== null || proc.signalCode !== null ? resolve() : proc.once('exit', resolve));
    const fakeBrowser = (connected, close) => {
        const proc = spawn('sleep', ['30']);
        return { proc, browser: { connected, close, process: () => proc } };
    };

    const disconnected = fakeBrowser(false, async () => { throw new Error('close() must not be called when disconnected'); });
    await closeBrowserHard(disconnected.browser);
    await exited(disconnected.proc);
    assert.strictEqual(disconnected.proc.signalCode, 'SIGKILL', 'a disconnected browser must be killed');

    const hung = fakeBrowser(true, () => new Promise(() => {}));
    await assert.rejects(closeBrowserHard(hung.browser, 50), /Browser close timeout/, 'a hung close still reports the timeout');
    await exited(hung.proc);
    assert.strictEqual(hung.proc.signalCode, 'SIGKILL', 'a hung browser must be killed after the timeout');

    const clean = fakeBrowser(true, async () => { clean.proc.kill('SIGTERM'); await exited(clean.proc); });
    await closeBrowserHard(clean.browser);
    assert.strictEqual(clean.proc.signalCode, 'SIGTERM', 'a normal close is left alone');
    await closeBrowserHard(null);

    // No crashpad handler: it is never reaped under a PID-1 node and leaks 2 zombies per launch
    assert.ok(new BaseScraper(1).getBrowserArgs('1.2.3.4:5').includes('--disable-crashpad-for-testing'));

    // proxyCountries keeps only that shop's allowed countries, and falls back to all when none are left
    const geo = new BaseScraper(3, { proxyCountries: ['HU'], listProxies: async () => [
        { proxy_address: '1.1.1.1', port: 1, country_code: 'HU' },
        { proxy_address: '2.2.2.2', port: 2, country_code: 'AT' },
    ] });
    geo.log = () => {};
    await geo.init();
    assert.deepStrictEqual(geo.proxyList, ['1.1.1.1:1'], 'only HU proxies for a HU-only shop');
    const none = new BaseScraper(3, { proxyCountries: ['SK'], listProxies: async () => [{ proxy_address: '2.2.2.2', port: 2, country_code: 'AT' }] });
    const warned = [];
    none.log = (m, level) => warned.push(level);
    await none.init();
    assert.deepStrictEqual(none.proxyList, ['2.2.2.2:2'], 'no allowed proxy: use all rather than none');
    assert.ok(warned.includes('WARN'));
    const all = new BaseScraper(1, { listProxies: async () => [{ proxy_address: '2.2.2.2', port: 2, country_code: 'AT' }] });
    all.log = () => {};
    await all.init();
    assert.deepStrictEqual(all.proxyList, ['2.2.2.2:2'], 'no proxyCountries: unchanged');

    console.log('scraper-core self-check passed');
})();
