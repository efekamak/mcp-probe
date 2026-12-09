import assert from "node:assert/strict";
import * as path from "node:path";
import { describe, it } from "node:test";
import { pathToFileURL } from "node:url";

type ViewState = { query: string; transport: string; status: string; sort: string };

type SiteModule = {
  DEFAULT_VIEW_STATE: Readonly<ViewState>;
  TRANSPORT_FILTERS: readonly string[];
  STATUS_FILTERS: readonly string[];
  SORT_MODES: readonly string[];
  MAX_QUERY_LENGTH: number;
  sanitizeQuery: (raw: unknown) => string;
  parseViewState: (search: unknown) => ViewState;
  serializeViewState: (state: Partial<ViewState> | null | undefined, existingSearch?: string) => string;
  hasActiveFilters: (state: Partial<ViewState> | null | undefined) => boolean;
  matchesEntry: (entry: unknown, state: ViewState) => boolean;
};

const ui = (await import(pathToFileURL(path.join(process.cwd(), "site", "app.js")).href)) as SiteModule;

describe("scorecard shareable URL state (site/app.js)", () => {
  it("exposes the whitelists the UI controls use", () => {
    assert.deepEqual([...ui.TRANSPORT_FILTERS], ["all", "http", "stdio"]);
    assert.deepEqual([...ui.STATUS_FILTERS], ["all", "failed", "warned", "passed"]);
    assert.deepEqual([...ui.SORT_MODES], ["score-asc", "score-desc", "tokens-desc", "tools-desc", "name-asc"]);
    assert.deepEqual({ ...ui.DEFAULT_VIEW_STATE }, { query: "", transport: "all", status: "all", sort: "score-asc" });
    assert.ok(Object.isFrozen(ui.DEFAULT_VIEW_STATE));
  });

  it("parses valid params and normalizes case and whitespace", () => {
    assert.deepEqual(ui.parseViewState("?q=playwright&transport=stdio&status=failed&sort=tokens-desc"), {
      query: "playwright",
      transport: "stdio",
      status: "failed",
      sort: "tokens-desc",
    });
    assert.deepEqual(ui.parseViewState("transport=%20HTTP%20&status=Passed&sort=NAME-ASC"), {
      query: "",
      transport: "http",
      status: "passed",
      sort: "name-asc",
    });
    assert.equal(ui.parseViewState("?q=search+docs").query, "search docs");
    // First occurrence wins for duplicated keys.
    assert.equal(ui.parseViewState("?transport=http&transport=stdio").transport, "http");
  });

  it("falls back to defaults for invalid, hostile, or malformed input", () => {
    const hostile = [
      "?transport=ftp&status=error&sort=__proto__",
      "?transport=<script>alert(1)</script>&status=javascript:alert(1)&sort=score-asc;drop",
      "?status=constructor&sort=toString&transport=all%00",
      "?sort[]=score-desc&status=%E0%A4%A",
    ];
    for (const search of hostile) {
      const st = ui.parseViewState(search);
      assert.equal(st.transport, "all", search);
      assert.equal(st.status, "all", search);
      assert.equal(st.sort, "score-asc", search);
    }
    for (const junk of [undefined, null, 42, {}, ["?q=x"]]) {
      assert.deepEqual(ui.parseViewState(junk), { ...ui.DEFAULT_VIEW_STATE });
    }
  });

  it("sanitizes the free-text query: strips control and invisible characters and caps length", () => {
    const xss = '<img src=x onerror="alert(1)">';
    // Markup is kept as inert text (it is only ever used as an input value and substring needle).
    assert.equal(ui.parseViewState(`?q=${encodeURIComponent(xss)}`).query, xss);
    assert.equal(ui.sanitizeQuery("a\u0000b\nc​d‮e﻿f\u0085g"), "abcdefg");
    assert.equal(ui.sanitizeQuery("x".repeat(500)).length, ui.MAX_QUERY_LENGTH);
    assert.equal(ui.sanitizeQuery(undefined), "");
    assert.equal(ui.sanitizeQuery(123), "");
  });

  it("serializes only non-default values, keeps unrelated params, and round-trips", () => {
    assert.equal(ui.serializeViewState(ui.DEFAULT_VIEW_STATE), "");
    assert.equal(ui.serializeViewState({ ...ui.DEFAULT_VIEW_STATE, query: "   " }), "");
    assert.equal(
      ui.serializeViewState({ query: " search docs ", transport: "http", status: "warned", sort: "tools-desc" }),
      "?q=search+docs&transport=http&status=warned&sort=tools-desc",
    );
    // Unknown values are never written back to the address bar.
    assert.equal(ui.serializeViewState({ query: "", transport: "evil", status: "<x>", sort: "nope" }), "");
    // Managed keys are replaced; unrelated keys survive.
    assert.equal(
      ui.serializeViewState({ ...ui.DEFAULT_VIEW_STATE, status: "failed" }, "?utm_source=x&status=passed&q=old"),
      "?utm_source=x&status=failed",
    );
    assert.equal(ui.serializeViewState(null), "");

    const states: ViewState[] = [
      { query: "a&b=c#d?e", transport: "stdio", status: "passed", sort: "name-asc" },
      { query: "ünïcödé 検索", transport: "all", status: "failed", sort: "score-desc" },
      { query: "", transport: "http", status: "all", sort: "score-asc" },
    ];
    for (const st of states) {
      assert.deepEqual(ui.parseViewState(ui.serializeViewState(st)), st);
    }
  });

  it("reports active filters for the Reset button (sort alone is not a filter)", () => {
    assert.equal(ui.hasActiveFilters(ui.DEFAULT_VIEW_STATE), false);
    assert.equal(ui.hasActiveFilters({ ...ui.DEFAULT_VIEW_STATE, sort: "tools-desc" }), false);
    assert.equal(ui.hasActiveFilters({ ...ui.DEFAULT_VIEW_STATE, query: "  " }), false);
    assert.equal(ui.hasActiveFilters({ ...ui.DEFAULT_VIEW_STATE, query: "x" }), true);
    assert.equal(ui.hasActiveFilters({ ...ui.DEFAULT_VIEW_STATE, transport: "http" }), true);
    assert.equal(ui.hasActiveFilters({ ...ui.DEFAULT_VIEW_STATE, status: "warned" }), true);
    assert.equal(ui.hasActiveFilters({ ...ui.DEFAULT_VIEW_STATE, status: "bogus" }), false);
    assert.equal(ui.hasActiveFilters(undefined), false);
  });

  it("feeds parsed URL state straight into the existing filter logic", () => {
    const entry = {
      id: "angular-cli-mcp",
      name: "Angular CLI MCP",
      package: "@angular/cli",
      report: { status: "warned", score: 80, target: { transport: "stdio" }, context: { tools: [{ name: "list_projects" }] } },
    };
    assert.equal(ui.matchesEntry(entry, ui.parseViewState("?q=LIST_PROJECTS&transport=stdio&status=warned")), true);
    assert.equal(ui.matchesEntry(entry, ui.parseViewState("?transport=http")), false);
    assert.equal(ui.matchesEntry(entry, ui.parseViewState("?status=passed")), false);
    assert.equal(ui.matchesEntry(entry, ui.parseViewState("?status=<script>")), true);
  });
});
