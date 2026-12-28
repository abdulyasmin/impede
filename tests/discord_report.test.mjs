// SPDX-License-Identifier: AGPL-3.0-or-later
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import test from "node:test";

import {
    classifyReport,
    consumeReporterMessage,
    createReporterState,
    extractFindArgs,
    extractSelectorTokens,
    inspectCompatibility,
    recordStartResult,
} from "./discord_report_helpers.mjs";

test("reporter messages retain only Impede compatibility failures", () => {
    const state = createReporterState();
    const findArgs = extractFindArgs('const module = findByPropsLazy("KEEP_ME", "ALSO_KEEP");');
    const consume = (args, text = args.join(" ")) => consumeReporterMessage(state, args, text, "Impede", findArgs);

    consume(["[REPORTER_META]", { buildNumber: 123456 }]);
    consume(["[Vencord]", "WebpackPatcher:", "Patch by Impede had no effect (Module id is 42): /missing/\nextra detail"]);
    consume(["[Vencord]", "WebpackPatcher:", "Patch by OtherPlugin errored (Module id is 9): unrelated"]);
    consume(["[Vencord]", "PluginManager:", "Failed to start OtherPlugin\nnot ours"]);
    consume(["[Vencord]", "PluginManager:", "Failed to start Impede\nstartup error"]);
    consume(["[Vencord]", "Reporter:", "Webpack Find Fail:", 'findByPropsLazy("IGNORE_ME")']);
    consume(["[Vencord]", "Reporter:", "Webpack Find Fail:", 'findByPropsLazy("KEEP_ME")']);

    assert.equal(state.build, "build 123456");
    assert.deepEqual(state.failures.patches, ["had no effect (module 42): /missing/"]);
    assert.deepEqual(state.failures.starts, ["Failed to start Impede: startup error"]);
    assert.deepEqual(state.failures.finds, ['findByPropsLazy("KEEP_ME")']);
});

test("a start that failed without a logged error is still reported once", () => {
    const quiet = createReporterState();
    recordStartResult(quiet, "Impede", true);
    assert.deepEqual(quiet.failures.starts, []);
    recordStartResult(quiet, "Impede", false);
    assert.deepEqual(quiet.failures.starts, ["Failed to start Impede: Vencord's startPlugin returned false; see the run log"]);

    const logged = createReporterState();
    consumeReporterMessage(
        logged,
        ["[Vencord]", "PluginManager:", "Failed to start Impede\n", {}],
        "[Vencord] PluginManager: Failed to start Impede\n Error: start broke",
        "Impede",
        [],
    );
    recordStartResult(logged, "Impede", false);
    assert.deepEqual(logged.failures.starts, ["Failed to start Impede: Error: start broke"]);
});

test("fatal and completion messages finish with distinct results", () => {
    const fatalState = createReporterState();
    const fatal = consumeReporterMessage(
        fatalState,
        ["[Vencord]", "LazyChunkLoader:", "A fatal error occurred:"],
        "rendered fatal message",
        "Impede",
        [],
    );
    assert.deepEqual(fatal, { finished: true, error: "the reporter failed: rendered fatal message" });

    const completeState = createReporterState();
    const complete = consumeReporterMessage(
        completeState,
        ["[Vencord]", "Reporter:", "Finished test"],
        "finished",
        "Impede",
        [],
    );
    assert.deepEqual(complete, { finished: true, error: null });
});

test("missing reporter dependencies make the live reporter incomplete", t => {
    const fixture = mkdtempSync(join(tmpdir(), "impede-reporter-empty-test-"));
    t.after(() => rmSync(fixture, { recursive: true, force: true }));
    const reporter = fileURLToPath(new URL("./discord_report.mjs", import.meta.url));

    const result = spawnSync(process.execPath, [reporter], {
        cwd: fixture,
        encoding: "utf8",
    });

    assert.equal(result.status, 2, result.stdout + result.stderr);
    assert.match(result.stdout, /the check did not finish: Cannot find module 'puppeteer-core'/);
});

test("live reporter rejects a bundle without Impede", t => {
    const fixture = mkdtempSync(join(tmpdir(), "impede-reporter-no-plugin-test-"));
    t.after(() => rmSync(fixture, { recursive: true, force: true }));
    const moduleDir = join(fixture, "node_modules/puppeteer-core");
    mkdirSync(moduleDir, { recursive: true });
    mkdirSync(join(fixture, "dist"));
    writeFileSync(join(fixture, "package.json"), '{"private":true}\n');
    writeFileSync(join(fixture, "dist/browser.js"), "// Impede was expected here\n");
    writeFileSync(join(moduleDir, "index.js"), `
        const finishedMessage = ["[Vencord]", "Reporter:", "Finished test"];
        const consoleEvent = {
            args: () => finishedMessage.map(value => ({ jsonValue: async () => value })),
            text: () => finishedMessage.join(" "),
        };
        module.exports = {
            async launch() {
                let consoleHandler;
                const page = {
                    async setUserAgent() {},
                    async setBypassCSP() {},
                    on(type, handler) {
                        if (type === "console") consoleHandler = handler;
                    },
                    async evaluateOnNewDocument() {},
                    async goto() {
                        consoleHandler(consoleEvent);
                    },
                    async evaluate(callback, ...args) {
                        global.document = {
                            styleSheets: [{
                                ownerNode: { tagName: "LINK" },
                                cssRules: [{ cssText: ".matching-token {}" }],
                            }],
                        };
                        global.Vencord = {
                            Plugins: { plugins: {} },
                            Webpack: { wreq: { m: { one: function moduleFactory() {} } } },
                            WebpackPatcher: { patches: [] },
                        };
                        global.__impedeInspectCompatibility = () => ({ unmatched: [], missing: [] });
                        return callback(...args);
                    },
                };
                return {
                    newPage: async () => page,
                    process: () => ({ kill() {} }),
                    async close() {},
                };
            },
        };
    `);
    const reporter = fileURLToPath(new URL("./discord_report.mjs", import.meta.url));

    const result = spawnSync(process.execPath, [reporter], {
        cwd: fixture,
        encoding: "utf8",
    });

    assert.equal(result.status, 2, result.stdout + result.stderr);
    assert.match(result.stdout, /the check did not finish: Impede is missing from Vencord's plugin registry/);
});

test("browser launch failures always make the live reporter incomplete", t => {
    const fixture = mkdtempSync(join(tmpdir(), "impede-reporter-test-"));
    t.after(() => rmSync(fixture, { recursive: true, force: true }));
    const moduleDir = join(fixture, "node_modules/puppeteer-core");
    mkdirSync(moduleDir, { recursive: true });
    mkdirSync(join(fixture, "dist"));
    writeFileSync(join(fixture, "package.json"), '{"private":true}\n');
    writeFileSync(join(fixture, "dist/browser.js"), "// Impede\n");
    writeFileSync(join(moduleDir, "index.js"), `
        const { appendFileSync } = require("node:fs");
        module.exports = { launch() {
            appendFileSync(process.env.MOCK_LAUNCH_LOG, process.env.MOCK_REJECTION + "\\n");
            return Promise.reject(process.env.MOCK_REJECTION === "empty-error" ? new Error("") : "launch failed");
        } };
    `);
    const reporter = fileURLToPath(new URL("./discord_report.mjs", import.meta.url));
    const launchLog = join(fixture, "launches.log");

    for (const rejection of ["empty-error", "string"]) {
        const result = spawnSync(process.execPath, [reporter], {
            cwd: fixture,
            encoding: "utf8",
            env: { ...process.env, MOCK_LAUNCH_LOG: launchLog, MOCK_REJECTION: rejection },
        });
        assert.equal(result.status, 2, result.stdout + result.stderr);
        assert.match(result.stdout, /the check did not finish/);
    }
    assert.deepEqual(readFileSync(launchLog, "utf8").trim().split("\n"), ["empty-error", "string"]);
});

test("stylesheet read failures make the live reporter incomplete", t => {
    const fixture = mkdtempSync(join(tmpdir(), "impede-reporter-stylesheet-test-"));
    t.after(() => rmSync(fixture, { recursive: true, force: true }));
    const moduleDir = join(fixture, "node_modules/puppeteer-core");
    mkdirSync(moduleDir, { recursive: true });
    mkdirSync(join(fixture, "dist"));
    writeFileSync(join(fixture, "package.json"), '{"private":true}\n');
    writeFileSync(join(fixture, "dist/browser.js"), "// Impede\n");
    const mockPuppeteerModule = () => {
        const finishedMessage = ["[Vencord]", "Reporter:", "Finished test"];
        const consoleEvent = {
            args: () => finishedMessage.map(value => ({ jsonValue: async () => value })),
            text: () => finishedMessage.join(" "),
        };
        module.exports = {
            async launch() {
                let consoleHandler;
                const page = {
                    async setUserAgent() {},
                    async setBypassCSP() {},
                    on(type, handler) {
                        if (type === "console") consoleHandler = handler;
                    },
                    async evaluateOnNewDocument() {},
                    async goto() {
                        consoleHandler(consoleEvent);
                    },
                    async evaluate(callback, ...args) {
                        global.document = {
                            styleSheets: [
                                {
                                    ownerNode: { tagName: "LINK" },
                                    href: "https://cdn.example/readable.css",
                                    cssRules: [{ cssText: ".readable_hash {}" }],
                                },
                                {
                                    ownerNode: { tagName: "LINK" },
                                    href: "https://cdn.example/unavailable.css",
                                    get cssRules() {
                                        throw new Error("cssRules unavailable");
                                    },
                                },
                            ],
                        };
                        global.Vencord = {
                            Plugins: { plugins: { Impede: {} }, startPlugin: plugin => (plugin.started = true) },
                            Webpack: { wreq: { m: { one: function moduleFactory() {} } } },
                            WebpackPatcher: { patches: [] },
                        };
                        global.__impedeInspectCompatibility = () => ({ unmatched: [], missing: [] });
                        global.fetch = () => process.env.MOCK_FETCH_RESULT === "reject"
                            ? Promise.reject(new Error("network unavailable"))
                            : Promise.resolve({
                                ok: false,
                                status: 503,
                                statusText: "Service Unavailable",
                                text: async () => "error page",
                            });
                        return callback(...args);
                    },
                };
                return {
                    newPage: async () => page,
                    process: () => ({ kill() {} }),
                    async close() {},
                };
            },
        };
    };
    writeFileSync(join(moduleDir, "index.js"), "(" + mockPuppeteerModule.toString() + ")();");
    const reporter = fileURLToPath(new URL("./discord_report.mjs", import.meta.url));

    for (const [fetchResult, detail] of [
        ["reject", /network unavailable/],
        ["http-503", /HTTP 503 Service Unavailable/],
    ]) {
        const result = spawnSync(process.execPath, [reporter], {
            cwd: fixture,
            encoding: "utf8",
            env: { ...process.env, MOCK_FETCH_RESULT: fetchResult },
        });
        assert.equal(result.status, 2, result.stdout + result.stderr);
        assert.match(result.stdout, /the check did not finish/);
        assert.match(result.stdout, /https:\/\/cdn\.example\/unavailable\.css/);
        assert.match(result.stdout, detail);
    }
});

test("selector extraction and fixture inspection cover all:true patches and composed menu ids", () => {
    const theme = `
        /* ignored .commented-out */
        [class*="themeClass_"], #guild-header-popout-premium-subscribe,
        [data-testid="known-value"], [role="button"], .missingClass { display: none; }
    `;
    const plugin = `
const HIDE_SELECTORS = {
    one: ['[class*="pluginClass_"]', '#settings-entry', '[data-plugin="missing-plugin-value"]'],
};
`;
    const tokens = extractSelectorTokens(plugin, theme);
    assert.deepEqual(tokens.get('[class*="themeClass_"]'), { kind: "class", value: "themeClass_" });
    assert.equal(tokens.has('[role="button"]'), false);
    assert.deepEqual(tokens.get('[class*="pluginClass_"]'), { kind: "class", value: "pluginClass_" });
    assert.deepEqual(tokens.get("#settings-entry"), { kind: "id", value: "settings-entry" });
    assert.deepEqual(tokens.get('[data-plugin="missing-plugin-value"]'), {
        kind: "value",
        value: "missing-plugin-value",
    });
    assert.deepEqual(tokens.get("#guild-header-popout-premium-subscribe"), {
        kind: "id",
        value: "guild-header-popout-premium-subscribe",
    });

    const result = inspectCompatibility(
        "Impede",
        [
            { plugin: "Impede", all: true, find: "missing-all-patch" },
            { plugin: "Impede", all: true, find: /present-regex/ },
            { plugin: "Impede", all: false, find: "ignored-without-all" },
            { plugin: "Impede", find: "known-value" },
            { plugin: "Impede", find: "shared-find" },
            { plugin: "Impede", all: true, find: "shared-find" },
            { plugin: "OtherPlugin", all: true, find: "unrelated" },
            { plugin: "OtherPlugin", find: "shared-find" },
        ],
        [
            'module with "guild-header-popout" and "premium-subscribe" shared-find',
            "known-value present-regex pluginClass_ settings-entry shared-find",
        ],
        ["themeClass_hash"],
        [...tokens],
    );
    assert.deepEqual(result.unmatched, [
        "found no module (all: true): missing-all-patch",
        "find matches 2 modules, and the patch applies only to the first one loaded: shared-find",
    ]);
    assert.deepEqual(result.missing, ['[data-plugin="missing-plugin-value"]', ".missingClass"]);
});

test("result classification distinguishes clean, broken and incomplete checks", () => {
    const clean = createReporterState().failures;
    const broken = createReporterState().failures;
    broken.selectors.push(".missing");

    assert.deepEqual(classifyReport(clean), { kind: "clean", exitCode: 0 });
    assert.deepEqual(classifyReport(broken), { kind: "compatibility-failure", exitCode: 1 });
    assert.deepEqual(classifyReport(clean, { incomplete: true }), { kind: "incomplete", exitCode: 2 });
});

test("the live workflow runs for reporter runtime changes only", () => {
    const root = dirname(fileURLToPath(import.meta.url));
    const workflow = readFileSync(join(root, "../.forgejo/workflows/report.yml"), "utf8");
    const pathLine = workflow.match(/^\s+paths:\s*\[([^\]]+)\]/m)?.[1] ?? "";
    const paths = [...pathLine.matchAll(/'([^']+)'/g)].map(match => match[1]);

    assert.ok(paths.includes("tests/discord_report_helpers.mjs"));
    assert.equal(paths.includes("tests/discord_report.test.mjs"), false);
    assert.equal(paths.includes("README.md"), false);
});
