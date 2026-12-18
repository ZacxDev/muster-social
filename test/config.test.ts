import { test } from "node:test";
import assert from "node:assert/strict";
import { parseConfig } from "../src/config.ts";

const base = { server_url: "https://muster.example.com", sites: { x: { account: "@example_me" } } };

test("a minimal config takes the defaults", () => {
  const c = parseConfig(base);
  assert.equal(c.server_url, "https://muster.example.com");
  assert.equal(c.sites.x?.account, "example_me", "a leading @ is dropped");
  assert.equal(c.sites.x?.min_gap_seconds, 900);
  assert.equal(c.sites.x?.allow_mentions, false);
  assert.equal(c.browser.headless, false);
  assert.equal(c.claim_wait_seconds, 25);
});

test("unknown keys are refused at every level", () => {
  assert.throws(() => parseConfig({ ...base, sever_url: "x" }), /unknown key sever_url/u);
  assert.throws(() => parseConfig({ ...base, browser: { user_dta_dir: "/x" } }), /unknown key browser\.user_dta_dir/u);
  assert.throws(() => parseConfig({ ...base, sites: { x: { account: "a", allow_mention: true } } }), /unknown key sites\.x\.allow_mention/u);
  assert.throws(() => parseConfig({ ...base, sites: { reddit: { account: "a" } } }), /unknown site/u);
});

test("an enabled site needs its account", () => {
  assert.throws(() => parseConfig({ ...base, sites: { linkedin: {} } }), /account is required/u);
  assert.equal(parseConfig({ ...base, sites: { linkedin: { enabled: false } } }).sites.linkedin?.enabled, false);
});

test("server_url must be https (or loopback); there is no attach-to-browser mode", () => {
  assert.throws(() => parseConfig({ ...base, server_url: "http://muster.example.com" }), /https/u);
  assert.equal(parseConfig({ ...base, server_url: "http://muster.example.com", allow_insecure_http: true }).server_url, "http://muster.example.com");
  assert.throws(() => parseConfig({ ...base, browser: { cdp_endpoint: "http://127.0.0.1:9222" } }), /unknown key browser\.cdp_endpoint/u);
  assert.throws(() => parseConfig({ ...base, browser: { mode: "persistent" } }), /unknown key browser\.mode/u);
});

const withMeta = (meta: Record<string, unknown>) => ({
  server_url: "https://muster.example.com",
  sites: { instagram: { account: "17840000000000001" } },
  meta: {
    graph_version: "v24.0", token_env: "META_GRAPH_TOKEN",
    media_host: { put_url: "https://media.example.com/a/{sha256}.{ext}", public_url: "https://media.example.com/{sha256}.{ext}" },
    ...meta,
  },
});

test("meta.insights_token_env names an environment variable (never a value); optional", () => {
  assert.equal(parseConfig(withMeta({})).meta?.insights_token, undefined);
  assert.deepEqual(parseConfig(withMeta({ insights_token_env: "META_INSIGHTS_TOKEN" })).meta?.insights_token, { env: "META_INSIGHTS_TOKEN" });
  for (const bad of ["meta-insights", "lower_case", "1STARTS_WITH_DIGIT", "", "test-insights-token", 42]) {
    assert.throws(() => parseConfig(withMeta({ insights_token_env: bad })), /meta\.insights_token_env is an environment variable name/u, String(bad));
  }
  assert.throws(() => parseConfig(withMeta({ insights_token_env: "A", insights_token_file: "/x" })), /meta\.insights_token_file or meta\.insights_token_env, not both/u);
  assert.deepEqual(parseConfig(withMeta({ insights_token_file: "/run/secrets/insights" })).meta?.insights_token, { file: "/run/secrets/insights" });
  assert.throws(() => parseConfig(withMeta({ insights_token: "x" })), /unknown key meta\.insights_token$/u);
});

test("numbers are range-checked", () => {
  assert.throws(() => parseConfig({ ...base, claim_wait_seconds: 60 }), /claim_wait_seconds/u);
  assert.throws(() => parseConfig({ ...base, sites: { x: { account: "a", min_gap_seconds: -1 } } }), /min_gap_seconds/u);
});
