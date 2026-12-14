import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseConfig } from "../src/config.ts";

const CONTRIB = join(import.meta.dirname, "..", "contrib");
const examples = readdirSync(CONTRIB).filter((f) => f.endsWith(".json")).sort();

test("contrib holds the two example configs", () => {
  assert.deepEqual(examples, ["config.example.json", "config.meta.example.json"]);
});

for (const f of examples) {
  test(`contrib/${f} is a config the plugin accepts`, () => {
    parseConfig(JSON.parse(readFileSync(join(CONTRIB, f), "utf8")));
  });
}

test("the Graph API example is the container layout the README documents", () => {
  const c = parseConfig(JSON.parse(readFileSync(join(CONTRIB, "config.meta.example.json"), "utf8")));
  assert.equal(c.token_file, "/state/token");
  assert.equal(c.state_dir, "/state");
  assert.equal(c.media_root, "/state/media");
  assert.deepEqual(Object.keys(c.sites).sort(), ["facebook", "facebook_story", "instagram", "instagram_story"]);
  assert.deepEqual([c.sites.instagram_story?.enabled, c.sites.facebook_story?.enabled], [false, false], "the story venues are shown, and off");
  assert.deepEqual(c.meta?.token, { env: "META_GRAPH_TOKEN" });
  assert.equal(c.meta?.media_host.auth_header, "Authorization");
  assert.deepEqual(c.meta?.media_host.auth, { env: "MEDIA_HOST_AUTH" });
});
