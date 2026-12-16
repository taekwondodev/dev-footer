import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { mock } from "node:test";
import { fileURLToPath } from "node:url";

const relativeAgentDir = fileURLToPath(new URL("../../", import.meta.url));
const agentDir = existsSync(join(relativeAgentDir, "install/current-version"))
  ? relativeAgentDir
  : (process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi/agent"));
const release = readFileSync(join(agentDir, "install/current-version"), "utf8").trim();
const modules = join(agentDir, "install/releases", release, "node_modules");
const { createJiti } = await import(join(modules, "jiti/lib/jiti.mjs"));
const piRoot = join(modules, "@earendil-works/pi-coding-agent");
const piTuiRoot = join(modules, "@earendil-works/pi-tui");

const jiti = createJiti(import.meta.url, {
  alias: {
    "@earendil-works/pi-coding-agent": `${piRoot}/dist/index.js`,
    "@earendil-works/pi-tui": `${piTuiRoot}/dist/index.js`,
  },
});

const [
  pi,
  piTui,
  { getThemeByName },
  { loadExtensions },
  devFooterMod,
  headerMod,
  hudMod,
  hudControllerMod,
  listMod,
  listControllerMod,
  repoMod,
  rowsMod,
  readUrlMod,
  sessionMod,
  statsMod,
  viewMod,
] = await Promise.all([
  import(`${piRoot}/dist/index.js`),
  import(`${piTuiRoot}/dist/index.js`),
  import(`${piRoot}/dist/modes/interactive/theme/theme.js`),
  import(`${piRoot}/dist/core/extensions/loader.js`),
  jiti.import("./index.ts"),
  jiti.import("./lib/header.ts"),
  jiti.import("./lib/hud.ts"),
  jiti.import("./lib/hud-controller.ts"),
  jiti.import("./lib/list.ts"),
  jiti.import("./lib/list-controller.ts"),
  jiti.import("./lib/repo.ts"),
  jiti.import("./lib/rows.ts"),
  jiti.import("./lib/read-url-rows.ts"),
  jiti.import("./lib/session.ts"),
  jiti.import("./lib/stats.ts"),
  jiti.import("./lib/view.ts"),
]);

pi.initTheme("dark", false);
const darkTheme = getThemeByName("dark");
const lightTheme = getThemeByName("light");
piTui.setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });

const hints = { keyText: (id) => (id === "app.tools.expand" ? "ctrl+o" : id) };

// 1. Transcript row render identity & invalidation
{
  const work = rowsMod.workRenderers();

  // LaunchRow: caches by (width, state.launch)
  const launchState = {};
  const launchRow = work.renderCall(
    { action: "delegate", taskId: "cache-renders", skill: "dev", access: "write" },
    darkTheme,
    { state: launchState, isPartial: false, isError: false, expanded: false, ...hints },
  );
  const firstLaunch = launchRow.render(80);
  assert.strictEqual(launchRow.render(80), firstLaunch, "LaunchRow returns same array on unchanged width/launch");
  const narrowLaunch = launchRow.render(40);
  assert.notStrictEqual(narrowLaunch, firstLaunch, "LaunchRow rebuilds on width change");
  assert.strictEqual(launchRow.render(40), narrowLaunch, "LaunchRow caches new width");
  work.renderResult(
    {
      content: [],
      details: {
        kind: "run",
        run: { id: "run-1", taskId: "cache-renders", status: "running", access: "write", requested: { model: "anthropic/claude-sonnet-4", effort: "high" } },
      },
    },
    { expanded: false },
    darkTheme,
    { args: { action: "delegate" }, state: launchState, isPartial: false, isError: false, ...hints },
  );
  const enrichedLaunch = launchRow.render(80);
  assert.notStrictEqual(enrichedLaunch, firstLaunch, "LaunchRow rebuilds when state.launch updates");
  assert.match(enrichedLaunch[0], /sonnet-4/, "LaunchRow shows resolved model metadata");
  assert.strictEqual(launchRow.render(80), enrichedLaunch, "LaunchRow caches after state.launch update");
  launchRow.invalidate();
  assert.notStrictEqual(launchRow.render(80), enrichedLaunch, "LaunchRow rebuilds after invalidate()");

  // ErrorRow: collapsed & expanded caching + precomputed cause
  for (const expanded of [false, true]) {
    const errorRow = new rowsMod.ErrorRow(
      "work failed: missing workspace; pass an existing path\nsecond line detail",
      expanded,
      darkTheme,
      hints,
    );
    const lines = errorRow.render(80);
    assert.strictEqual(errorRow.render(80), lines, `ErrorRow (expanded=${expanded}) caches render output`);
    if (!expanded) {
      assert.equal(lines.length, 1);
      assert.match(lines[0], /missing workspace/);
      assert.match(lines[0], /ctrl\+o per i dettagli/);
    } else {
      assert.match(lines.join("\n"), /second line detail/);
    }
    const resized = errorRow.render(50);
    assert.notStrictEqual(resized, lines, `ErrorRow (expanded=${expanded}) rebuilds on width change`);
    errorRow.invalidate();
    assert.notStrictEqual(errorRow.render(50), resized, `ErrorRow (expanded=${expanded}) rebuilds after invalidate()`);
  }

  // PanelRow via inspectionRenderer & recoveryRenderer
  const panel = rowsMod.recoveryRenderer(
    { details: { attempts: ["abcdef123456"], unavailable: [{ id: "deadbeef99", error: "read failed: corrupt header" }] } },
    { expanded: false, ...hints },
    darkTheme,
  );
  assert.ok(panel, "recoveryRenderer builds a PanelRow");
  const panelLines = panel.render(80);
  assert.strictEqual(panel.render(80), panelLines, "PanelRow returns exact same array reference on repeated render");
  const panelWide = panel.render(100);
  assert.notStrictEqual(panelWide, panelLines, "PanelRow rebuilds on width change");
  assert.strictEqual(panel.render(100), panelWide, "PanelRow caches new width");
  panel.invalidate();
  assert.notStrictEqual(panel.render(100), panelWide, "PanelRow rebuilds after invalidate()");

  // CallRow & FactsRow via readUrlRenderers
  const readUrl = readUrlMod.readUrlRenderers();
  const readState = {};
  const callRow = readUrl.renderCall(
    { continuation: "tok@2048" },
    darkTheme,
    { state: readState, isPartial: false, isError: false, expanded: false, ...hints },
  );
  const callBefore = callRow.render(80);
  assert.strictEqual(callRow.render(80), callBefore, "CallRow returns same array when unchanged");
  const factsRow = readUrl.renderResult(
    {
      content: [],
      details: {
        requestedUrl: "https://example.com/docs",
        finalUrl: "https://docs.example.org/guide",
        title: "Performance Guide",
        method: "fetch",
        status: 200,
        offset: 0,
        end: 1500,
        totalChars: 1500,
        complete: true,
        limitations: [],
      },
    },
    { expanded: false },
    darkTheme,
    { args: { url: "https://example.com/docs" }, state: readState, isPartial: false, isError: false, ...hints },
  );
  const callAfter = callRow.render(80);
  assert.notStrictEqual(callAfter, callBefore, "CallRow rebuilds when state.source updates");
  assert.match(callAfter[0], /docs\.example\.org\/guide/, "CallRow renders resolved source URL");
  assert.strictEqual(callRow.render(80), callAfter, "CallRow caches updated source");
  callRow.invalidate();
  assert.notStrictEqual(callRow.render(80), callAfter, "CallRow rebuilds after invalidate()");

  const factsLines = factsRow.render(80);
  assert.strictEqual(factsRow.render(80), factsLines, "FactsRow returns same array on unchanged width");
  const factsNarrow = factsRow.render(45);
  assert.notStrictEqual(factsNarrow, factsLines, "FactsRow rebuilds on width change");
  assert.strictEqual(factsRow.render(45), factsNarrow, "FactsRow caches new width");
  factsRow.invalidate();
  assert.notStrictEqual(factsRow.render(45), factsNarrow, "FactsRow rebuilds after invalidate()");
}
console.log("ok - transcript row render identity and invalidation");

// 2. HUD lazy layout & sanitization + ordered() grouping/ranking
{
  const place = {
    folder: "dev-footer\x1b]52;c;evil\x07\nline2",
    repoUrl: "https://github.com/taekwondodev/dev-footer\x1b]52;c;u\x07",
    branch: "feat/perf\x1b]52;c;b\x07\tbranch",
    pullRequest: { number: 2, url: "https://github.com/taekwondodev/dev-footer/pull/2\x1b]52;c;p\x07", state: "open" },
    diff: { added: 142, removed: 38 },
    worktrees: 2,
    session: "perf session\x1b]52;c;s\x07\nnext",
    model: "claude-sonnet-4-5\x1b]52;c;m\x07",
    thinking: "high\x1b]52;c;t\x07",
  };
  const telemetry = {
    context: { percent: 64 },
    cost: 1.42,
    cacheHit: 88.5,
    clock: { remainingMs: 125_000 },
    runs: [100, 400, 900, 250],
  };

  const cleaned = hudMod.sanitizePlace(place);
  for (const field of [
    cleaned.folder,
    cleaned.repoUrl,
    cleaned.branch,
    cleaned.pullRequest.url,
    cleaned.session,
    cleaned.model,
    cleaned.thinking,
  ]) {
    assert.ok(!field.includes("\x1b"), "sanitizePlace strips ESC from every string field");
    assert.ok(!field.includes("\x07"), "sanitizePlace strips BEL from every string field");
    assert.ok(!field.includes("\n") && !field.includes("\t"), "sanitizePlace flattens newlines/tabs");
  }

  for (const width of [160, 110, 90, 50, 30]) {
    const rows = hudMod.hudRows(darkTheme, place, telemetry, width, true);
    assert.equal(rows.length, 3, `hudRows at width ${width} returns blank + 2 grid rows`);
    assert.equal(rows[0], "", "hudRows starts with a blank row");
    for (const row of rows) {
      assert.ok(piTui.visibleWidth(row) <= width, `hudRows row stays within width ${width} (got ${piTui.visibleWidth(row)})`);
      assert.ok(!row.includes("\x1b]52;"), "OSC 52 control sequences in untrusted fields are stripped");
      assert.ok(!row.includes("\n"), "newlines in untrusted fields become spaces");
    }
  }
  // Wide width keeps secondary row (session name) and PR number; narrow (<100) starts compact (drops PR & secondary)
  const wide = hudMod.hudRows(darkTheme, place, telemetry, 160, false).join("\n");
  assert.match(wide, /#2/, "wide HUD keeps pull request");
  assert.match(wide, /perf session/, "wide HUD keeps secondary session name");
  const narrow = hudMod.hudRows(darkTheme, place, telemetry, 90, false).join("\n");
  assert.doesNotMatch(narrow, /#2/, "narrow HUD drops pull request at compact detail");
  assert.doesNotMatch(narrow, /perf session/, "narrow HUD drops secondary row at compact detail");

  // ordered(): root/leaf grouping, active leaf elevates settled coordinator, start/complete ordering
  const mkChild = (id, status, opts = {}) => ({
    id,
    taskId: id,
    status,
    coordinator: opts.coordinator ?? false,
    startedAt: opts.startedAt ?? 0,
    ...(opts.completedAt === undefined ? {} : { completedAt: opts.completedAt }),
    ...(opts.parent === undefined ? {} : { parent: opts.parent }),
    turns: 1,
  });
  const children = [
    mkChild("done-old", "completed", { startedAt: 1, completedAt: 10 }),
    mkChild("done-new", "completed", { startedAt: 2, completedAt: 20 }),
    mkChild("coord-settled", "completed", { coordinator: true, startedAt: 5, completedAt: 15 }),
    mkChild("leaf-done", "completed", { parent: "coord-settled", startedAt: 6, completedAt: 12 }),
    mkChild("leaf-running", "running", { parent: "coord-settled", startedAt: 7 }),
    mkChild("run-later", "running", { startedAt: 8 }),
    mkChild("run-earlier", "running", { startedAt: 3 }),
    mkChild("orphan-failed", "failed", { parent: "missing-parent", startedAt: 4, completedAt: 9 }),
  ];
  const rows = listMod.ordered(children);
  assert.deepEqual(
    rows.map((r) => [r.child.id, r.leaf, r.live]),
    [
      // Running rank roots: run-earlier (startedAt 3), run-later (startedAt 8), coord-settled (rank=running via leaf-running, settled byStatus)
      // Wait: coord-settled has status=completed (STATUS_ORDER 5) while run-earlier/run-later have status=running (0),
      // so tie-breaking equal rank (0) by byStatus puts running roots first (3 then 8), then coord-settled + its leaves!
      ["run-earlier", false, true],
      ["run-later", false, true],
      ["coord-settled", false, true],
      ["leaf-running", true, true],
      ["leaf-done", true, true],
      ["orphan-failed", false, false],
      ["done-new", false, false],
      ["done-old", false, false],
    ],
    "ordered() groups leaves under roots, elevates coordinators with running leaves, and preserves status/time ordering",
  );

  // listRows(): hide ordinary live activities (tool/thinking/writing), keep retrying (warning) & failed (error), let normal tasks breathe
  const longTaskId = "refactor-subagent-footer-activity-rendering-x";
  const activityView = {
    sessionId: "sess-activity",
    children: [
      { ...mkChild("r-tool", "running", { startedAt: 1_000 }), taskId: longTaskId, model: "anthropic/claude-sonnet-4", activity: { kind: "tool", name: "grep", target: "src/work-controller.ts" } },
      { ...mkChild("r-think", "running", { startedAt: 2_000 }), taskId: "audit-types", activity: { kind: "thinking" } },
      { ...mkChild("r-write", "running", { startedAt: 3_000 }), taskId: "draft-summary", activity: { kind: "writing" } },
      { ...mkChild("r-retry", "running", { startedAt: 4_000 }), taskId: "retry-task", activity: { kind: "retrying", message: "429 rate limit" } },
      { ...mkChild("f-err", "failed", { startedAt: 5_000, completedAt: 9_000 }), taskId: "broken-task", error: "boom" },
    ],
    commands: { running: 0, quiet: [] },
    blocks: { agentsBlocked: false, reactivationSuspended: false },
  };
  const renderedRows = listMod.listRows(darkTheme, activityView, 140, 10_000, 0);
  assert.equal(renderedRows.length, 5);
  assert.doesNotMatch(renderedRows[0], /grep|work-controller\.ts/, "running tool activity is hidden from child row");
  assert.match(renderedRows[0], new RegExp(longTaskId.replaceAll("-", " ")), "normal row lets long task name use available width");
  assert.doesNotMatch(renderedRows[1], /thinking/, "thinking activity is hidden from child row");
  assert.doesNotMatch(renderedRows[2], /writing/, "writing activity is hidden from child row");
  assert.ok(renderedRows[3].includes(darkTheme.fg("warning", "retrying: 429 rate limit")), "retrying activity renders in warning color");
  assert.ok(renderedRows[4].includes(darkTheme.fg("error", "failed")), "failed status renders in error color");

  const emptyRetryView = {
    sessionId: "sess-retry-empty",
    children: [{ ...mkChild("r-retry-empty", "running", { startedAt: 0 }), taskId: "retry-blank", activity: { kind: "retrying", message: "   " } }],
    commands: { running: 0, quiet: [] },
    blocks: { agentsBlocked: false, reactivationSuspended: false },
  };
  const emptyRetryRows = listMod.listRows(darkTheme, emptyRetryView, 120, 5_000, 0);
  assert.ok(emptyRetryRows[0].includes(darkTheme.fg("warning", "retrying")), "blank retrying message renders plain warning label");
  assert.doesNotMatch(emptyRetryRows[0], /retrying:/, "blank retrying message omits trailing colon");

  for (const width of [120, 90, 60]) {
    for (const row of listMod.listRows(darkTheme, activityView, width, 10_000, 0)) {
      assert.ok(piTui.visibleWidth(row) <= width, `listRows stays within width ${width} (got ${piTui.visibleWidth(row)})`);
    }
  }
}
console.log("ok - HUD lazy layout, sanitization, and list ordering");

// 3. Incremental SessionStatsTracker matches full sessionStats across appends, branches, compaction, and switches
{
  const msg = (id, role, ts, usage) => ({
    type: "message",
    id,
    timestamp: new Date(ts).toISOString(),
    message:
      role === "assistant"
        ? { role: "assistant", content: [], usage }
        : role === "toolResult"
          ? { role: "toolResult", content: [], ...(usage ? { usage } : {}) }
          : { role: "user", content: [] },
  });
  const usageEntry = (id, ts, totalCost) => ({
    type: "usage",
    id,
    timestamp: new Date(ts).toISOString(),
    usage: { cost: { total: totalCost } },
  });
  const u = (input, cacheRead, cacheWrite, totalTokens, totalCost) => ({
    input,
    cacheRead,
    cacheWrite,
    totalTokens,
    cost: { total: totalCost },
  });

  const tracker = new statsMod.SessionStatsTracker();
  const entries = [];
  const branch = [];
  const t0 = Date.UTC(2026, 0, 1, 12, 0, 0);

  const checkSync = (sessionId, label) => {
    const leafId = branch.at(-1)?.id ?? null;
    const expected = statsMod.sessionStats(entries, branch);
    const actual = tracker.update(sessionId, leafId, entries, branch).stats;
    assert.deepEqual(actual, expected, `SessionStatsTracker matches sessionStats at: ${label}`);
  };

  checkSync("s1", "empty session");
  const appendBoth = (entry, label) => {
    entries.push(entry);
    branch.push(entry);
    checkSync("s1", label);
  };

  // Multi-run linear appends including zero-token turns, tool results, usage entries, and > SPARK_RUNS runs
  for (let run = 1; run <= 11; run += 1) {
    appendBoth(msg(`u-${run}`, "user", t0 + run * 10_000), `user ${run}`);
    if (run === 3) {
      appendBoth(msg(`a-${run}-zero`, "assistant", t0 + run * 10_000 + 1000, u(0, 0, 0, 0, 0)), "zero-token assistant");
    }
    appendBoth(
      msg(`a-${run}-1`, "assistant", t0 + run * 10_000 + 2000, u(100 * run, 50 * run, 10, 200 * run, 0.05)),
      `assistant ${run}.1`,
    );
    appendBoth(msg(`tr-${run}`, "toolResult", t0 + run * 10_000 + 3000, u(0, 0, 0, 0, 0.01)), `toolResult ${run}`);
    appendBoth(
      msg(`a-${run}-2`, "assistant", t0 + run * 10_000 + 4000, u(50, 150, 0, 100, 0.02)),
      `assistant ${run}.2`,
    );
    if (run % 4 === 0) {
      appendBoth(usageEntry(`use-${run}`, t0 + run * 10_000 + 5000, 0.03), `usage ${run}`);
    }
    if (run === 1) {
      const s = tracker.update("s1", branch.at(-1).id, entries, branch).stats;
      assert.ok(Math.abs(s.cost - 0.08) < 1e-12, "run 1 cost equals 0.05 + 0.01 + 0.02");
      assert.equal(s.cacheHit, 75, "run 1 cacheHit equals 150 / (50 + 150) * 100");
      assert.deepEqual(s.runs, [300], "run 1 sums both assistant turns into one run");
      assert.equal(s.lastRequestAt, t0 + 14_000, "run 1 lastRequestAt matches latest assistant timestamp");
    }
    if (run === 3) {
      const s = tracker.update("s1", branch.at(-1).id, entries, branch).stats;
      assert.deepEqual(s.runs, [300, 500, 700], "zero-token assistant turn does not emit a zero run");
    }
  }

  // Independent hand-computed expectations after 11 runs (2 usage entries at runs 4 and 8)
  // Cost: 11 * (0.05 + 0.01 + 0.02) + 2 * 0.03 = 0.88 + 0.06 = 0.94
  // Runs: last SPARK_RUNS (8) of [300, 500, 700, 900, 1100, 1300, 1500, 1700, 1900, 2100, 2300]
  const snap1 = tracker.update("s1", branch.at(-1).id, entries, branch);
  assert.ok(Math.abs(snap1.stats.cost - 0.94) < 1e-12, "11-run total cost matches hand calculation");
  assert.equal(snap1.stats.cacheHit, 75, "11-run cacheHit matches latest assistant prompt ratio");
  assert.deepEqual(snap1.stats.runs, [900, 1100, 1300, 1500, 1700, 1900, 2100, 2300], "runs keeps last SPARK_RUNS positive runs");
  assert.equal(snap1.stats.lastRequestAt, t0 + 114_000, "11-run lastRequestAt matches final assistant timestamp");

  // Repeated update with no change keeps same snapshot and version
  const snap2 = tracker.update("s1", branch.at(-1).id, entries, branch);
  assert.strictEqual(snap2.stats, snap1.stats, "no-op tracker update preserves snapshot reference");
  assert.equal(snap2.version, snap1.version, "no-op tracker update preserves version");

  // Branch switch (tree navigation to earlier ancestor + new branch entry)
  const sideUser = msg("u-alt", "user", t0 + 999_000);
  const sideAsst = msg("a-alt", "assistant", t0 + 999_500, u(10, 90, 0, 777, 0.25));
  entries.push(sideUser, sideAsst);
  const altBranch = [...branch.slice(0, 4), sideUser, sideAsst];
  const altStats = tracker.update("s1", sideAsst.id, entries, altBranch).stats;
  assert.deepEqual(altStats, statsMod.sessionStats(entries, altBranch), "branch switch matches full recompute");
  assert.ok(Math.abs(altStats.cost - 1.19) < 1e-12, "branch switch cost sums all entries (0.94 + 0.25)");
  assert.equal(altStats.cacheHit, 90, "branch switch cacheHit reflects new branch leaf");
  assert.deepEqual(altStats.runs, [300, 777], "branch switch runs reflect only active branch");
  assert.equal(altStats.lastRequestAt, t0 + 999_500, "branch switch lastRequestAt reflects new leaf");

  // Compaction (shorter branch)
  const compacted = [
    { type: "compaction", id: "cmp-1", timestamp: new Date(t0 + 1_000_000).toISOString(), usage: { cost: { total: 0.04 } } },
    sideAsst,
  ];
  entries.push(compacted[0]);
  const compactedStats = tracker.update("s1", sideAsst.id, entries, compacted).stats;
  assert.deepEqual(compactedStats, statsMod.sessionStats(entries, compacted), "compaction matches full recompute");
  assert.ok(Math.abs(compactedStats.cost - 1.23) < 1e-12, "compaction adds 0.04 to total cost");
  assert.deepEqual(compactedStats.runs, [777], "compaction resets runs to surviving branch");

  // Session switch
  const s2Entries = [msg("s2-u1", "user", t0), msg("s2-a1", "assistant", t0 + 500, u(20, 80, 0, 55, 0.07))];
  const s2Stats = tracker.update("s2", "s2-a1", s2Entries, s2Entries).stats;
  assert.deepEqual(s2Stats, statsMod.sessionStats(s2Entries, s2Entries), "session switch matches full recompute");
  assert.ok(Math.abs(s2Stats.cost - 0.07) < 1e-12, "session switch resets cost");
  assert.equal(s2Stats.cacheHit, 80, "session switch computes fresh cacheHit");
  assert.deepEqual(s2Stats.runs, [55], "session switch resets runs");
  assert.equal(s2Stats.lastRequestAt, t0 + 500, "session switch updates lastRequestAt");
}
console.log("ok - incremental SessionStatsTracker equivalence");

// 4. Subagent list controller: render caching & ticker coalescing under mock.timers
{
  const events = pi.createEventBus();
  const fakePi = { events };
  const controller = listControllerMod.createListController(fakePi);
  let renderRequests = 0;
  let listWidget;
  const fakeTui = { requestRender() { renderRequests += 1; } };
  const fakeCtx = {
    mode: "tui",
    sessionManager: { getSessionId: () => "sess-list" },
    ui: {
      setWidget(key, factory) {
        assert.equal(key, listControllerMod.LIST_WIDGET);
        listWidget = factory(fakeTui, darkTheme);
      },
    },
  };

  mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
  try {
    controller.start(fakeCtx);
    const emptyLines = listWidget.render(100);
    assert.deepEqual(emptyLines, []);
    assert.strictEqual(listWidget.render(100), emptyLines, "empty list widget caches array identity");

    const emitView = (status, turns) =>
      events.emit(viewMod.WORK_VIEW_EVENT, {
        sessionId: "sess-list",
        children: [{ id: "c1", taskId: "build-feature", status, coordinator: false, startedAt: 0, turns }],
        commands: { running: 0, quiet: [] },
        blocks: { agentsBlocked: false, reactivationSuspended: false },
      });

    // Idle -> active renders immediately and starts ticker
    emitView("running", 1);
    assert.equal(renderRequests, 1, "idle -> active transition requests immediate render");
    const activeLines = listWidget.render(100);
    assert.match(activeLines[0], /↻ 1/);
    assert.ok(!activeLines[0].includes("undefined"), "running row after empty startup render uses valid spinner glyph, never 'undefined'");
    assert.ok(activeLines[0].includes(darkTheme.fg("accent", headerMod.SPINNER[0])), "running row starts with styled spinner glyph");
    assert.ok(piTui.visibleWidth(activeLines[0]) <= 100, `running row stays within width 100 (got ${piTui.visibleWidth(activeLines[0])})`);
    assert.strictEqual(listWidget.render(100), activeLines, "repeated render in same 100ms frame preserves identity");

    // Burst of 10 active updates while ticker is running must NOT trigger 10 extra immediate renders
    for (let turn = 2; turn <= 11; turn += 1) emitView("running", turn);
    assert.equal(renderRequests, 1, "burst of active WORK_VIEW_EVENTs coalesces with active ticker");

    // Next 100ms spinner tick requests 1 render and shows the latest turn (11)
    mock.timers.tick(100);
    assert.equal(renderRequests, 2, "next spinner tick drives one coalesced render");
    const nextTickLines = listWidget.render(100);
    assert.notStrictEqual(nextTickLines, activeLines, "updated view + next frame renders fresh rows");
    assert.match(nextTickLines[0], /↻ 11/, "coalesced render reflects latest view");

    // Active -> idle renders immediately and stops ticker
    emitView("completed", 12);
    assert.equal(renderRequests, 3, "active -> idle transition renders immediately");
    const settledLines = listWidget.render(100);
    assert.match(settledLines[0], /↻ 12/);
    mock.timers.tick(1000);
    assert.equal(renderRequests, 3, "ticker stops when idle");
    assert.strictEqual(listWidget.render(100), settledLines, "settled list widget caches across time advances");
    listWidget.invalidate();
    assert.notStrictEqual(listWidget.render(100), settledLines, "list widget rebuilds after invalidate()");
  } finally {
    controller.shutdown();
    listWidget?.dispose();
    events.clear();
    mock.timers.reset();
  }
}
console.log("ok - subagent list render caching and ticker coalescing");

// 5. HUD controller: render caching, stale-cwd race fix, and turn_end + agent_end coalescing
{
  const deferred = () => {
    let resolve;
    const promise = new Promise((r) => { resolve = r; });
    return { promise, resolve };
  };

  let repoCalls = [];
  let prCalls = [];
  let invalidated = [];
  let nextRepoPromise;

  const deps = {
    readRepoFacts(cwd) {
      repoCalls.push(cwd);
      return nextRepoPromise ? nextRepoPromise(cwd) : Promise.resolve({ worktrees: 0 });
    },
    readPullRequest(cwd, branch) {
      prCalls.push([cwd, branch]);
      return Promise.resolve({ number: 99, url: "https://github.com/a/b/pull/99", state: "open" });
    },
    invalidateRepoMeta(cwd) {
      invalidated.push(cwd);
    },
  };

  let thinkingLevel = "medium";
  const fakePi = { getThinkingLevel: () => thinkingLevel };
  const hud = hudControllerMod.createHudController(fakePi, deps);

  let footerComp;
  let footerRenders = 0;
  let branch = "feat/race";
  let cwd = "/repo/old";
  let sessionId = "s-old";
  let sessionName = "old";
  let leafId = "l1";
  let entries = [];
  let branchEntries = [];
  let theme = darkTheme;
  const fakeTui = { requestRender() { footerRenders += 1; } };
  const fakeFooterData = {
    getGitBranch: () => branch,
    onBranchChange: () => () => {},
  };
  const makeCtx = () => ({
    mode: "tui",
    model: { provider: "anthropic", id: "claude-sonnet-4", reasoning: true },
    getContextUsage: () => ({ tokens: 1000, contextWindow: 100_000, percent: 1 }),
    sessionManager: {
      getCwd: () => cwd,
      getSessionId: () => sessionId,
      getLeafId: () => leafId,
      getSessionName: () => sessionName,
      getEntries: () => entries,
      getBranch: () => branchEntries,
    },
    ui: {
      get theme() { return theme; },
      setFooter(factory) {
        footerComp?.dispose();
        footerComp = factory ? factory(fakeTui, theme, fakeFooterData) : undefined;
      },
    },
  });

  // Stale-cwd race: oldCwd lookup resolves AFTER switching to newCwd
  const oldLookup = deferred();
  const newLookup = deferred();
  nextRepoPromise = (dir) => (dir === "/repo/old" ? oldLookup.promise : newLookup.promise);

  hud.start(makeCtx());
  assert.deepEqual(repoCalls, ["/repo/old"]);
  assert.deepEqual(invalidated, ["/repo/old"]);

  // Verify HUD render caching & invalidation
  const hudLines1 = footerComp.render(120);
  assert.strictEqual(footerComp.render(120), hudLines1, "HUD component returns exact same array reference when unchanged");
  const hudLinesNarrow = footerComp.render(80);
  assert.notStrictEqual(hudLinesNarrow, hudLines1, "HUD component rebuilds on width change");
  assert.strictEqual(footerComp.render(80), hudLinesNarrow, "HUD component caches new width");
  footerComp.invalidate();
  assert.notStrictEqual(footerComp.render(80), hudLinesNarrow, "HUD component rebuilds after invalidate()");
  // Theme change invalidates cache
  theme = lightTheme;
  const hudLight = footerComp.render(80);
  assert.notStrictEqual(hudLight, hudLinesNarrow, "HUD component rebuilds when theme changes");
  theme = darkTheme;

  // Switch session/cwd while oldLookup is still pending
  hud.shutdown();
  cwd = "/repo/new";
  sessionId = "s-new";
  sessionName = "new";
  hud.start(makeCtx());
  footerRenders = 0;

  // Resolve stale oldCwd lookup with distinct facts -> must be discarded and trigger newCwd lookup instead
  oldLookup.resolve({ url: "https://github.com/old/repo", defaultBranch: "main", worktrees: 5, diff: { added: 999, removed: 1 } });
  await Promise.resolve();
  await Promise.resolve();
  assert.deepEqual(prCalls, [], "stale oldCwd lookup must NOT call readPullRequest(oldCwd)");
  assert.equal(footerRenders, 0, "stale oldCwd lookup must NOT trigger footer render");
  assert.doesNotMatch(footerComp.render(140).join("\n"), /\+999/, "stale oldCwd diff must NOT appear in new session HUD");
  assert.deepEqual(repoCalls, ["/repo/old", "/repo/new"], "queued stale refresh runs for newCwd");

  // Resolve newCwd lookup -> applies repo facts and then resolves PR #99 (2 renders total)
  newLookup.resolve({ url: "https://github.com/new/repo", defaultBranch: "main", worktrees: 1, diff: { added: 7, removed: 2 } });
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(footerRenders, 2, "current cwd lookup triggers footer render for repo facts and PR");
  const newHud = footerComp.render(140).join("\n");
  assert.match(newHud, /\+7/, "current cwd diff renders");
  assert.match(newHud, /#99/, "current cwd PR renders");
  assert.deepEqual(prCalls, [["/repo/new", "feat/race"]], "PR lookup runs only for current cwd");

  // Read-only turn_end skips scan; mutating turn_end + immediate agent_end runs ONLY ONE scan
  mock.timers.enable({ now: Date.now(), apis: ["setTimeout", "Date"] });
  try {
    repoCalls = [];
    nextRepoPromise = () => Promise.resolve({ url: "https://github.com/new/repo", defaultBranch: "main", worktrees: 1, diff: { added: 8, removed: 2 } });
    mock.timers.tick(5_000);
    const ctx = makeCtx();
    hud.onTurnEnd({ toolResults: [{ toolName: "read" }, { toolName: "grep" }] }, ctx);
    hud.onTurnEnd({ toolResults: [] }, ctx);
    assert.deepEqual(repoCalls, [], "read-only turn_end events skip repo scans");

    hud.onTurnEnd({ toolResults: [{ toolName: "edit" }] }, ctx);
    hud.onAgentEnd(ctx);
    await Promise.resolve();
    await Promise.resolve();
    assert.deepEqual(repoCalls, ["/repo/new"], "back-to-back mutating turn_end + agent_end runs only one git scan");

    // Even after the scan completes, an immediate agent_end within the coalesce window does not rescan
    hud.onAgentEnd(ctx);
    assert.deepEqual(repoCalls, ["/repo/new"], "agent_end right after completed scan is coalesced");

    // After the coalesce window passes, a standalone agent_end can scan once
    mock.timers.tick(3_000);
    hud.onAgentEnd(ctx);
    await Promise.resolve();
    assert.deepEqual(repoCalls, ["/repo/new", "/repo/new"], "agent_end after coalesce window refreshes once");

    // workspace tool turn refreshes repo facts immediately on turn_end
    repoCalls = [];
    assert.equal(hudControllerMod.turnMutated({ toolResults: [{ toolName: "powershell" }] }), false, "Windows powershell tool is ignored on macOS dev");
    assert.equal(hudControllerMod.turnMutated({ toolResults: [{ toolName: "workspace" }] }), true, "workspace toolResult counts as mutating");
    assert.equal(
      hudControllerMod.turnMutated({ message: { role: "assistant", content: [{ type: "toolCall", name: "workspace" }] } }),
      true,
      "workspace assistant toolCall counts as mutating",
    );
    hud.onTurnEnd({ toolResults: [{ toolName: "workspace" }] }, ctx);
    await Promise.resolve();
    assert.deepEqual(repoCalls, ["/repo/new"], "workspace turn_end triggers immediate repo scan");
  } finally {
    hud.shutdown();
    footerComp?.dispose();
    mock.timers.reset();
  }
}
console.log("ok - HUD caching, stale-cwd race guard, and repo refresh coalescing");

// 5b. Dev conversations started outside Git: no repository reads, folder named from home
{
  const savedHome = process.env.HOME;
  process.env.HOME = "/Users/test";
  const repoCalls = [];
  const invalidated = [];
  const deps = {
    readRepoFacts(cwd) {
      repoCalls.push(cwd);
      return Promise.resolve({ worktrees: 0 });
    },
    readPullRequest() {
      throw new Error("no pull request lookup expected");
    },
    invalidateRepoMeta(cwd) {
      invalidated.push(cwd);
    },
  };
  const hud = hudControllerMod.createHudController({ getThinkingLevel: () => "medium" }, deps);
  const NON_GIT = [{ type: "custom", id: "m", parentId: null, timestamp: "", customType: "dev/mode", data: { mode: "non-git" } }];
  let footerComp;
  let branchChanged;
  let cwd = "/Users/test";
  let entries = NON_GIT;
  const fakeFooterData = {
    getGitBranch: () => null,
    onBranchChange: (listener) => {
      branchChanged = listener;
      return () => {};
    },
  };
  const makeCtx = () => ({
    mode: "tui",
    model: { provider: "anthropic", id: "claude-sonnet-4", reasoning: false },
    getContextUsage: () => undefined,
    sessionManager: {
      getCwd: () => cwd,
      getSessionId: () => `s-${cwd}`,
      getLeafId: () => null,
      getSessionName: () => undefined,
      getEntries: () => entries,
      getBranch: () => [],
    },
    ui: {
      theme: darkTheme,
      setFooter(factory) {
        footerComp?.dispose();
        footerComp = factory ? factory({ requestRender() {} }, darkTheme, fakeFooterData) : undefined;
      },
    },
  });
  const visible = (lines) => lines.join("\n").replace(/\x1b\[[0-9;]*m|\x1b\]8;[^\x07]*\x07/g, "");
  const folder = () => {
    const row = visible(footerComp.render(160)).split("\n").find((line) => line.includes("claude-sonnet-4"));
    return row.slice(0, row.indexOf("claude-sonnet-4")).trim().split(/\s+/).at(-1);
  };
  try {
    const ctx = makeCtx();
    hud.start(ctx);
    assert.equal(folder(), "~", "home is drawn as ~");
    hud.onTurnEnd({ toolResults: [{ toolName: "bash" }, { toolName: "write" }] }, ctx);
    hud.onAgentEnd(ctx);
    branchChanged();
    hud.toggle(ctx);
    hud.toggle(ctx);
    await Promise.resolve();
    assert.deepEqual(repoCalls, [], "non-Git sessions never read repository facts");
    assert.deepEqual(invalidated, [], "non-Git sessions never touch repository metadata");

    for (const [dir, expected] of [
      ["/Users/test/Documents/notes", "~/Documents/notes"],
      ["/Users/testing", "testing"],
      ["/tmp/scratch", "scratch"],
    ]) {
      hud.shutdown();
      cwd = dir;
      hud.start(makeCtx());
      assert.equal(folder(), expected, `non-Git ${dir} is drawn as ${expected}`);
    }
    assert.deepEqual(repoCalls, [], "no repository reads across non-Git sessions");

    hud.shutdown();
    cwd = "/Users/test/repo";
    entries = [];
    hud.start(makeCtx());
    assert.equal(folder(), "repo", "Git sessions keep the checkout folder name");
    assert.deepEqual(repoCalls, ["/Users/test/repo"], "Git sessions still read repository facts");
  } finally {
    hud.shutdown();
    footerComp?.dispose();
    process.env.HOME = savedHome;
  }
}
console.log("ok - non-Git sessions skip repository reads and name the folder from home");

// 6. Real git repo metadata cache + invalidation
{
  const fixture = mkdtempSync(join(tmpdir(), "dev-footer-repo-"));
  try {
    const git = (...args) => execFileSync("git", args, { cwd: fixture, stdio: "ignore" });
    git("init");
    git("remote", "add", "origin", "https://github.com/taekwondodev/dev-footer.git");
    git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "core.hooksPath=/dev/null", "commit", "--allow-empty", "-m", "init");
    writeFileSync(join(fixture, "a.txt"), "one\ntwo\n");
    const first = await repoMod.readRepoFacts(fixture);
    assert.equal(first.url, "https://github.com/taekwondodev/dev-footer");
    assert.deepEqual(first.diff, { added: 2, removed: 0 });

    // Mutate remote URL in git config: cached metadata keeps old URL until invalidated, while diff still updates
    git("remote", "set-url", "origin", "https://github.com/taekwondodev/renamed.git");
    writeFileSync(join(fixture, "a.txt"), "one\ntwo\nthree\n");
    const cached = await repoMod.readRepoFacts(fixture);
    assert.equal(cached.url, "https://github.com/taekwondodev/dev-footer", "static repo metadata is cached per cwd");
    assert.deepEqual(cached.diff, { added: 3, removed: 0 }, "dynamic diff still updates while metadata is cached");

    repoMod.invalidateRepoMeta(fixture);
    const refreshed = await repoMod.readRepoFacts(fixture);
    assert.equal(refreshed.url, "https://github.com/taekwondodev/renamed", "invalidateRepoMeta forces static metadata reload");

    // Bounded untracked file counting (> 16 files exercises worker pool)
    for (let i = 0; i < 20; i += 1) writeFileSync(join(fixture, `u-${i}.txt`), "line1\nline2\n");
    const many = await repoMod.readRepoFacts(fixture);
    assert.deepEqual(many.diff, { added: 43, removed: 0 }, "counts lines across >16 untracked files accurately");

    // Direct macOS binary paths and GitHub REST PR mapping
    assert.ok(
      repoMod.GIT_BINARY !== "/usr/bin/git" && repoMod.GIT_BINARY.endsWith("/git") && existsSync(repoMod.GIT_BINARY),
      `GIT_BINARY points directly to Xcode/CLT git (got ${repoMod.GIT_BINARY})`,
    );
    assert.equal(repoMod.GH_BINARY, "/opt/homebrew/bin/gh", "GH_BINARY points directly to Homebrew gh");
    assert.deepEqual(
      repoMod.restPullRequest({ number: 12, html_url: "https://github.com/taekwondodev/dev-footer/pull/12", state: "open", draft: false, merged_at: null }),
      { number: 12, url: "https://github.com/taekwondodev/dev-footer/pull/12", state: "open" },
      "restPullRequest maps open PR",
    );
    assert.deepEqual(
      repoMod.restPullRequest({ number: 13, html_url: "https://github.com/taekwondodev/dev-footer/pull/13", state: "open", draft: true, merged_at: null }),
      { number: 13, url: "https://github.com/taekwondodev/dev-footer/pull/13", state: "draft" },
      "restPullRequest maps draft PR",
    );
    assert.deepEqual(
      repoMod.restPullRequest({ number: 14, html_url: "https://github.com/taekwondodev/dev-footer/pull/14", state: "closed", draft: false, merged_at: "2026-12-01T00:00:00Z" }),
      { number: 14, url: "https://github.com/taekwondodev/dev-footer/pull/14", state: "merged" },
      "restPullRequest maps merged PR via merged_at",
    );
    assert.deepEqual(
      repoMod.restPullRequest({ number: 15, html_url: "https://github.com/taekwondodev/dev-footer/pull/15", state: "closed", draft: false, merged_at: null }),
      { number: 15, url: "https://github.com/taekwondodev/dev-footer/pull/15", state: "closed" },
      "restPullRequest maps closed unmerged PR",
    );
    assert.equal(repoMod.restPullRequest(undefined), undefined, "restPullRequest handles empty list");
    assert.equal(repoMod.restPullRequest({ number: "bad" }), undefined, "restPullRequest rejects malformed entry");

    // readPullRequest: REST + ETag 304 reuse, 401 token refresh, and fork fallback
    {
      const prRepo = mkdtempSync(join(tmpdir(), "dev-footer-pr-"));
      const forkRepo = mkdtempSync(join(tmpdir(), "dev-footer-fork-"));
      try {
        const g = (dir, ...args) => execFileSync("git", args, { cwd: dir, stdio: "ignore" });
        g(prRepo, "init");
        g(prRepo, "remote", "add", "origin", "git@github.com:taekwondodev/dev-footer.git");
        g(forkRepo, "init");
        g(forkRepo, "remote", "add", "origin", "git@github.com:taekwondodev/some-fork.git");
        g(forkRepo, "remote", "add", "upstream", "https://github.com/org/some-fork.git");

        const seenHeaders = [];
        let call = 0;
        let tokenVersion = 1;
        let invalidations = 0;
        let ghCalls = 0;
        const fetchMock = mock.method(globalThis, "fetch", async (_url, init) => {
          seenHeaders.push(init.headers);
          call += 1;
          if (call === 1) {
            return new Response(
              JSON.stringify([{ number: 42, html_url: "https://github.com/taekwondodev/dev-footer/pull/42", state: "open", draft: false, merged_at: null }]),
              { status: 200, headers: { etag: 'W/"pr-42"' } },
            );
          }
          if (call === 2) {
            return new Response(null, { status: 304 });
          }
          if (call === 3) {
            return new Response(null, { status: 401 });
          }
          return new Response(
            JSON.stringify([{ number: 43, html_url: "https://github.com/taekwondodev/dev-footer/pull/43", state: "open", draft: true, merged_at: null }]),
            { status: 200, headers: { etag: 'W/"pr-43"' } },
          );
        });
        try {
          const deps = {
            getToken: async () => `tok-${tokenVersion}`,
            invalidateToken: () => {
              invalidations += 1;
              tokenVersion += 1;
            },
            ghFallback: async () => {
              ghCalls += 1;
              return { number: 77, url: "https://github.com/org/some-fork/pull/77", state: "open" };
            },
          };
          const pr1 = await repoMod.readPullRequest(prRepo, "feat/etag", deps);
          assert.deepEqual(pr1, { number: 42, url: "https://github.com/taekwondodev/dev-footer/pull/42", state: "open" });
          const pr2 = await repoMod.readPullRequest(prRepo, "feat/etag", deps);
          assert.deepEqual(pr2, pr1, "HTTP 304 reuses ETag-cached PR");
          assert.equal(seenHeaders[1]["If-None-Match"], 'W/"pr-42"', "second REST request sends If-None-Match ETag");

          const pr3 = await repoMod.readPullRequest(prRepo, "feat/retry", deps);
          assert.equal(invalidations, 1, "HTTP 401 invalidates cached token once");
          assert.equal(seenHeaders[2].Authorization, "Bearer tok-1");
          assert.equal(seenHeaders[3].Authorization, "Bearer tok-2");
          assert.deepEqual(pr3, { number: 43, url: "https://github.com/taekwondodev/dev-footer/pull/43", state: "draft" });

          const forkPr = await repoMod.readPullRequest(forkRepo, "feat/upstream", deps);
          assert.equal(ghCalls, 1, "fork repo with upstream remote routes to gh fallback without REST fetch");
          assert.equal(call, 4, "fork fallback does not issue REST fetch");
          assert.deepEqual(forkPr, { number: 77, url: "https://github.com/org/some-fork/pull/77", state: "open" });
        } finally {
          fetchMock.mock.restore();
        }
      } finally {
        repoMod.invalidateRepoMeta(prRepo);
        repoMod.invalidateRepoMeta(forkRepo);
        rmSync(prRepo, { recursive: true, force: true });
        rmSync(forkRepo, { recursive: true, force: true });
      }
    }
  } finally {
    repoMod.invalidateRepoMeta(fixture);
    rmSync(fixture, { recursive: true, force: true });
  }
}
console.log("ok - repo static metadata cache, direct binaries, and REST PR mapping");

// 6b. Copy-on-write sanitization, HUD clock fast path, list template renderer, and pre-filtered parseSession
{
  // plain / oneLine / plainDeep copy-on-write, __proto__ safety, and Cc equivalence
  const cleanPayload = { id: "c1", nested: [{ label: "hello world", count: 3 }] };
  assert.strictEqual(headerMod.plain("clean\ntext\tok"), "clean\ntext\tok", "plain preserves clean strings");
  assert.strictEqual(headerMod.oneLine("clean text"), "clean text", "oneLine preserves clean strings");
  assert.strictEqual(headerMod.plainDeep(cleanPayload, headerMod.oneLine), cleanPayload, "plainDeep returns clean input untouched (COW)");
  const dirtyPayload = JSON.parse('{"__proto__":{"polluted":true},"bad\\u001bkey":"ok","keep":["a","b\\u0085c\\n\\td"],"cleanChild":{"x":"y"}}');
  const cleanedDeep = headerMod.plainDeep(dirtyPayload, headerMod.oneLine);
  assert.notStrictEqual(cleanedDeep, dirtyPayload, "plainDeep clones when dirty");
  assert.equal(cleanedDeep["bad key"], "ok", "plainDeep sanitizes dirty keys");
  assert.equal(cleanedDeep.keep[1], "b c d", "plainDeep strips C1 (0x85) and C0 controls");
  assert.strictEqual(cleanedDeep.cleanChild, dirtyPayload.cleanChild, "plainDeep preserves clean sibling subtrees");
  assert.ok(Object.hasOwn(cleanedDeep, "__proto__"), "plainDeep preserves own __proto__ data property without mutating prototype");
  assert.equal(cleanedDeep.polluted, undefined, "plainDeep does not pollute object prototype");
  assert.equal(headerMod.plain("a\x00b\nc\td\x9fe"), "a b\nc\td e", "plain strips C0/C1 while keeping newline and tab");

  // createHudRenderer matches hudRows across widths and clock transitions, truly skipping Row 1 work on same-width ticks
  const hudRenderer = hudMod.createHudRenderer();
  let boldCalls = 0;
  const spyTheme = new Proxy(darkTheme, {
    get(target, prop, receiver) {
      if (prop === "bold") {
        return (value) => {
          boldCalls += 1;
          return target.bold(value);
        };
      }
      const val = Reflect.get(target, prop, receiver);
      return typeof val === "function" ? val.bind(target) : val;
    },
  });
  const samplePlace = hudMod.sanitizePlace({
    folder: "dev-日本語",
    repoUrl: "https://github.com/taekwondodev/dev",
    branch: "feat/fast-hud",
    pullRequest: { number: 7, url: "https://github.com/taekwondodev/dev/pull/7", state: "open" },
    diff: { added: 12, removed: 4 },
    worktrees: 1,
    session: "speed",
    model: "claude-opus-5-5",
    thinking: "high",
  });
  const baseTele = { context: { percent: 55 }, cost: 0.42, cacheHit: 91.5, runs: [100, 300, 200] };
  for (const width of [160, 110, 90, 50, 30]) {
    const t1 = { ...baseTele, clock: { remainingMs: 125_000 } };
    const t2 = { ...baseTele, clock: { remainingMs: 124_000 } };
    const t3 = { ...baseTele, clock: { remainingMs: 55_000 } };
    const t4 = { ...baseTele, clock: "cold" };
    const t5 = { ...baseTele, clock: { remainingMs: 120_000 } };
    boldCalls = 0;
    const r1 = hudRenderer.render(spyTheme, samplePlace, t1, width);
    const afterFirst = boldCalls;
    const r2 = hudRenderer.render(spyTheme, samplePlace, t2, width);
    const afterSecond = boldCalls;
    const r3 = hudRenderer.render(spyTheme, samplePlace, t3, width);
    const r4 = hudRenderer.render(spyTheme, samplePlace, t4, width);
    const r5 = hudRenderer.render(spyTheme, samplePlace, t5, width);
    assert.deepEqual(r1, hudMod.hudRows(darkTheme, samplePlace, t1, width, true, true), `createHudRenderer matches hudRows at width ${width} (t1)`);
    assert.deepEqual(r2, hudMod.hudRows(darkTheme, samplePlace, t2, width, true, true), `createHudRenderer matches hudRows at width ${width} (t2)`);
    assert.deepEqual(r3, hudMod.hudRows(darkTheme, samplePlace, t3, width, true, true), `createHudRenderer matches hudRows at width ${width} (expiring)`);
    assert.deepEqual(r4, hudMod.hudRows(darkTheme, samplePlace, t4, width, true, true), `createHudRenderer matches hudRows at width ${width} (cold)`);
    assert.deepEqual(r5, hudMod.hudRows(darkTheme, samplePlace, t5, width, true, true), `createHudRenderer matches hudRows at width ${width} (cold->warm)`);
    if (width >= 90) {
      assert.ok(afterFirst > 0, `first render styles Row 1 at width ${width}`);
      assert.equal(afterSecond, afterFirst, `same-width clock tick skips Row 1 styling at width ${width}`);
    }
  }

  // createListRenderer: startup empty/zero-width renders before active view + frame/width equivalence
  const listRenderer = listMod.createListRenderer();
  assert.deepEqual(listRenderer.render(darkTheme, undefined, 100, 0, -1, -1, []), [], "empty initial render returns []");
  assert.deepEqual(listRenderer.render(darkTheme, undefined, 0, 0, -1, -1, []), [], "zero-width render returns []");
  const sampleView = {
    sessionId: "s-list-eq",
    children: [
      { id: "r1", taskId: "fast-render", status: "running", coordinator: false, startedAt: 1000, turns: 3, model: "anthropic/claude-opus-5-5", context: { percent: 44 } },
      { id: "r2", taskId: "retry-one", parent: "r1", status: "running", coordinator: false, startedAt: 2000, turns: 1, activity: { kind: "retrying", message: "429" } },
      { id: "d1", taskId: "done-one", status: "completed", coordinator: false, startedAt: 500, completedAt: 4500, turns: 2 },
    ],
    commands: { running: 1, quiet: [{ id: "q1", taskId: "watch-build", since: 0 }] },
    blocks: { agentsBlocked: false, reactivationSuspended: false },
  };
  const pre = listMod.ordered(sampleView.children);
  for (const width of [140, 90, 60, 20]) {
    for (let frame = 0; frame < 10; frame += 1) {
      const actual = listRenderer.render(darkTheme, sampleView, width, 10_000, frame, 10, pre);
      const expected = listMod.listRows(darkTheme, sampleView, width, 10_000, frame, pre);
      assert.deepEqual(actual, expected, `createListRenderer matches listRows at width=${width} frame=${frame}`);
    }
  }

  // parseSession skips irrelevant lines while preserving >512-char nestedCalls cursor advances and latest answer
  const jsonl = [
    JSON.stringify({ type: "session", cwd: "/Users/taekwondodev/Developer/dev-footer" }),
    JSON.stringify({ type: "message", message: { role: "user", content: [{ type: "text", text: "huge user payload".repeat(200) }] } }),
    JSON.stringify({ type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "tc-1", name: "read", arguments: { path: "/Users/taekwondodev/Developer/dev-footer/index.ts" } }, { type: "toolCall", id: "tc-2", name: "codemode", arguments: {} }, { type: "toolCall", id: "tc-3", name: "codemode", arguments: {} }] } }),
    JSON.stringify({ type: "message", message: { role: "toolResult", toolCallId: "tc-1", content: [{ type: "text", text: "x".repeat(50_000) }] } }),
    JSON.stringify({ type: "message", message: { role: "toolResult", toolCallId: "tc-2", content: [{ type: "text", text: "y".repeat(2_000) }], nestedCalls: { calls: [{ name: "grep", arguments: { pattern: "foo" } }] } } }),
    JSON.stringify({ type: "message", message: { role: "toolResult", toolCallId: "tc-ignored", content: [{ type: "text", text: "z".repeat(4_000) }] } }),
    JSON.stringify({ type: "message", message: { role: "toolResult", toolCallId: "tc-3", content: [{ type: "text", text: "w".repeat(2_000) }], nestedCalls: { calls: [{ name: "find", arguments: { pattern: "*.ts" } }] } } }),
    '{ "type": "message", "message": { "role": "assistant", "content": [{ "type": "text", "text": "Final answer" }] } }',
  ].join("\n");
  const parsed = sessionMod.parseSession(jsonl);
  assert.deepEqual(parsed, {
    state: "ready",
    trail: [["read index.ts", "grep foo", "find *.ts"]],
    answer: "Final answer",
  }, "parseSession produces exact trail across multiple >512-char nestedCalls toolResults");
}
console.log("ok - COW sanitization, HUD clock fast path, list template renderer, and parseSession");

// 7. Shutdown cleanup: repeated session_start / session_shutdown cycles do not leak onSessionRead listeners
{
  const events = pi.createEventBus();
  const handlers = new Map();
  const fakePi = {
    events,
    on(name, fn) { handlers.set(name, fn); },
    registerToolRenderer() {},
    registerMessageRenderer() {},
    registerEntryRenderer() {},
    registerCommand() {},
    getThinkingLevel: () => "medium",
  };
  devFooterMod.default(fakePi);

  let listRenderCount = 0;
  let widgetInstance;
  let footerInstance;
  const fixture = mkdtempSync(join(tmpdir(), "dev-footer-sess-"));
  try {
    const makeSessionCtx = (id) => ({
      mode: "tui",
      model: undefined,
      getContextUsage: () => undefined,
      sessionManager: {
        getSessionId: () => id,
        getLeafId: () => null,
        getCwd: () => fixture,
        getSessionName: () => undefined,
        getEntries: () => [],
        getBranch: () => [],
      },
      ui: {
        theme: darkTheme,
        setWidget(_key, factory) {
          widgetInstance?.dispose();
          widgetInstance = factory({ requestRender() { listRenderCount += 1; } }, darkTheme);
        },
        setFooter(factory) {
          footerInstance?.dispose();
          footerInstance = factory
            ? factory({ requestRender() {} }, darkTheme, { getGitBranch: () => null, onBranchChange: () => () => {} })
            : undefined;
        },
        notify() {},
      },
    });

    const waitForSession = (path) =>
      new Promise((resolve) => {
        if (sessionMod.cachedSession(path)?.state !== "loading") return resolve();
        const off = sessionMod.onSessionRead(() => {
          if (sessionMod.cachedSession(path)?.state !== "loading") {
            off();
            resolve();
          }
        });
      });

    // Cycle session_start / session_shutdown 5 times
    for (let i = 0; i < 5; i += 1) {
      handlers.get("session_start")({}, makeSessionCtx(`cycle-${i}`));
      handlers.get("session_shutdown")({}, {});
    }

    // While shut down, a session read must trigger 0 redraws
    const s1 = join(fixture, "s1.jsonl");
    writeFileSync(s1, `${JSON.stringify({ type: "session", cwd: fixture })}\n`);
    sessionMod.sessionRead(s1);
    await waitForSession(s1);
    assert.equal(listRenderCount, 0, "no onSessionRead listeners remain after session_shutdown");

    // Start one fresh session -> a new session read triggers exactly 1 redraw (not 6!)
    handlers.get("session_start")({}, makeSessionCtx("cycle-live"));
    const s2 = join(fixture, "s2.jsonl");
    writeFileSync(s2, `${JSON.stringify({ type: "session", cwd: fixture })}\n`);
    sessionMod.sessionRead(s2);
    await waitForSession(s2);
    assert.equal(listRenderCount, 1, "repeated start/shutdown cycles do not accumulate duplicate onSessionRead listeners");

    handlers.get("session_shutdown")({}, {});
  } finally {
    widgetInstance?.dispose();
    footerInstance?.dispose();
    events.clear();
    rmSync(fixture, { recursive: true, force: true });
  }
}
console.log("ok - onSessionRead listener cleanup across session_start/session_shutdown cycles");

// 8. Installed-Pi extension loader smoke test
{
  const scratch = mkdtempSync(join(tmpdir(), "dev-footer-loader-"));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  try {
    process.env.PI_CODING_AGENT_DIR = scratch;
    const loaded = await loadExtensions([fileURLToPath(new URL("./index.ts", import.meta.url))], scratch);
    assert.deepEqual(loaded.errors, [], "index.ts loads cleanly through Pi extension loader");
    assert.deepEqual(loaded.warnings ?? [], [], "index.ts produces no Pi loader warnings");
    assert.equal(loaded.extensions.length, 1);
    const extension = loaded.extensions[0];
    assert.deepEqual([...extension.commands.keys()], ["footer"], "only /footer command is registered");

    let nonTuiCalls = 0;
    const nonTuiCtx = {
      mode: "print",
      sessionManager: { getSessionId: () => "print-1", getCwd: () => scratch },
      ui: {
        setWidget() { nonTuiCalls += 1; },
        setFooter() { nonTuiCalls += 1; },
      },
    };
    for (const handler of extension.handlers.get("session_start")) await handler({}, nonTuiCtx);
    assert.equal(nonTuiCalls, 0, "non-TUI mode skips widget and footer setup");

    let footerFactories = 0;
    let footerCleared = 0;
    const notices = [];
    const tuiCtx = {
      mode: "tui",
      model: undefined,
      getContextUsage: () => undefined,
      sessionManager: {
        getSessionId: () => "tui-1",
        getLeafId: () => null,
        getCwd: () => scratch,
        getSessionName: () => undefined,
        getEntries: () => [],
        getBranch: () => [],
      },
      ui: {
        theme: darkTheme,
        setWidget() {},
        setFooter(factory) {
          if (factory) footerFactories += 1;
          else footerCleared += 1;
        },
        notify(msg) { notices.push(msg); },
      },
    };
    for (const handler of extension.handlers.get("session_start")) await handler({}, tuiCtx);
    assert.equal(footerFactories, 1, "TUI session_start installs footer");
    await extension.commands.get("footer").handler("", tuiCtx);
    assert.equal(footerCleared, 1, "/footer disables HUD footer");
    assert.equal(notices.at(-1), "Default footer restored");
    await extension.commands.get("footer").handler("", tuiCtx);
    assert.equal(footerFactories, 2, "/footer re-enables HUD footer");
    assert.equal(notices.at(-1), "HUD footer enabled");
    for (const handler of extension.handlers.get("session_shutdown")) await handler({}, tuiCtx);
  } finally {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    rmSync(scratch, { recursive: true, force: true });
  }
}
console.log("ok - installed-Pi extension loader and /footer command checks passed");
