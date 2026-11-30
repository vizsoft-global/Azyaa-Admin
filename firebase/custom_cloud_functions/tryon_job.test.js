const assert = require("assert");
const { runTryonJob } = require("./tryon_job.js");
const { withDefaults } = require("./tryon_generate_ops.js");
const { TryonError } = require("./tryon_providers.js");

const models = [
  { model_id: "g", provider_id: "google", model: "gem", api_style: "interactions", enabled: true, is_default: true, sort_order: 1, resolutions: ["1K"], default_resolution: "1K", timeout_seconds: 60, extra: { aspect_ratio: "3:4" } },
  { model_id: "o", provider_id: "openai", model: "gpt", api_style: "images_edit", enabled: true, sort_order: 2, resolutions: ["1024x1536"], default_resolution: "1024x1536", timeout_seconds: 90 },
];
const providers = { google: { provider_id: "google", kind: "gemini", enabled: true, api_key: "g-key", base_url: "" }, openai: { provider_id: "openai", kind: "openai", enabled: true, api_key: "o-key", base_url: "" } };

function world(change) {
  const log = { generate: [], completed: null, failed: null, saved: null };
  const request = Object.assign({ user_id: "u1", kind: "manual", person_image: "https://p", outfit_image: "https://o", credits_charged: 1 }, (change && change.request) || {});
  let clock = 1000;
  const deps = Object.assign(
    {
      claim: async () => request,
      loadConfig: async () => ({ settings: withDefaults({ fallback_model_id: "o" }), models, providers }),
      fetchImage: async (url) => ({ base64: "B64" + url, mimeType: "image/jpeg" }),
      generate: async (input, opts) => {
        log.generate.push({ model: input.model, style: input.apiStyle, key: input.apiKey, timeoutMs: opts.timeoutMs, prompt: input.prompt, resolution: input.resolution, images: input.images.length, extra: input.extra });
        return { images: [{ base64: "OUT", mimeType: "image/png" }], usage: null };
      },
      saveResult: async (uid, id, image) => {
        log.saved = { uid, id, image };
        return { url: "https://result", path: "users/u1/vto/r1.png" };
      },
      complete: async (id, fields) => {
        log.completed = fields;
      },
      fail: async (id, fields) => {
        log.failed = fields;
      },
      now: () => (clock += 500),
    },
    (change && change.deps) || {},
  );
  return { log, deps };
}

async function main() {
  // The usual run.
  let w = world();
  let out = await runTryonJob("r1", w.deps);
  assert.strictEqual(out.status, "completed");
  assert.deepStrictEqual(w.log.generate.map((g) => g.model), ["gem"]);
  assert.strictEqual(w.log.generate[0].key, "g-key");
  assert.strictEqual(w.log.generate[0].timeoutMs, 60000);
  assert.strictEqual(w.log.generate[0].images, 2);
  assert.strictEqual(w.log.generate[0].resolution, "1K");
  assert.deepStrictEqual(w.log.saved, { uid: "u1", id: "r1", image: { base64: "OUT", mimeType: "image/png" } });
  assert.strictEqual(w.log.completed.result, "https://result");
  assert.strictEqual(w.log.completed.result_path, "users/u1/vto/r1.png");
  assert.strictEqual(w.log.completed.model_id, "g");
  assert.strictEqual(w.log.completed.provider_id, "google");
  assert.strictEqual(w.log.completed.mime_type, "image/png");
  assert.ok(w.log.completed.duration_ms > 0);
  assert.strictEqual(w.log.failed, null);
  assert.ok(!JSON.stringify(w.log.completed).includes("g-key"), "the key is never written to the request");

  // Someone else already took it, or it is no longer waiting.
  w = world({ deps: { claim: async () => null } });
  out = await runTryonJob("r1", w.deps);
  assert.strictEqual(out.status, "skipped");
  assert.strictEqual(w.log.generate.length, 0);

  // The main model fails: the alternative runs and its name is what gets recorded.
  w = world({
    deps: {
      generate: async (input) => {
        w.log.generate.push({ model: input.model });
        if (input.model === "gem") throw new TryonError("provider_error", "down");
        return { images: [{ base64: "OUT2", mimeType: "image/png" }] };
      },
    },
  });
  out = await runTryonJob("r1", w.deps);
  assert.strictEqual(out.status, "completed");
  assert.deepStrictEqual(w.log.generate.map((g) => g.model), ["gem", "gpt"]);
  assert.strictEqual(w.log.completed.model_id, "o");
  assert.strictEqual(w.log.completed.attempts_made, 2);

  // A refused photo is not sent to a second provider.
  w = world({
    deps: {
      generate: async (input) => {
        w.log.generate.push({ model: input.model });
        throw new TryonError("blocked", "refused");
      },
    },
  });
  out = await runTryonJob("r1", w.deps);
  assert.strictEqual(out.status, "failed");
  assert.strictEqual(w.log.generate.length, 1);
  assert.strictEqual(w.log.failed.error_code, "blocked");
  assert.strictEqual(w.log.failed.error_detail, "refused");
  assert.strictEqual(w.log.completed, null);

  // Both fail: the last failure is recorded.
  w = world({
    deps: {
      generate: async (input) => {
        w.log.generate.push({ model: input.model });
        throw new TryonError(input.model === "gem" ? "invalid_key" : "rate_limited", "no " + input.model);
      },
    },
  });
  out = await runTryonJob("r1", w.deps);
  assert.strictEqual(w.log.generate.length, 2);
  assert.strictEqual(w.log.failed.error_code, "rate_limited");
  assert.strictEqual(w.log.failed.model_id, "o");

  // A picture that cannot be fetched.
  w = world({
    deps: {
      fetchImage: async () => {
        throw new TryonError("bad_input", "The photo could not be opened.");
      },
    },
  });
  out = await runTryonJob("r1", w.deps);
  assert.strictEqual(w.log.failed.error_code, "bad_input");
  assert.strictEqual(w.log.generate.length, 0);

  // Nothing set up.
  w = world({ deps: { loadConfig: async () => ({ settings: withDefaults({}), models: [], providers }) } });
  out = await runTryonJob("r1", w.deps);
  assert.strictEqual(w.log.failed.error_code, "no_model");

  // Switched off after the request was made.
  w = world({ deps: { loadConfig: async () => ({ settings: withDefaults({ enabled: false }), models, providers }) } });
  out = await runTryonJob("r1", w.deps);
  assert.strictEqual(w.log.failed.error_code, "no_model");
  assert.strictEqual(w.log.generate.length, 0);

  // A test request names its model and never falls back; a wishlist preview uses the pose prompt.
  w = world({
    request: { kind: "test", model_id: "o" },
    deps: {
      generate: async (input) => {
        w.log.generate.push({ model: input.model });
        throw new TryonError("provider_error", "down");
      },
    },
  });
  await runTryonJob("r1", w.deps);
  assert.deepStrictEqual(w.log.generate.map((g) => g.model), ["gpt"]);
  w = world({ request: { kind: "wishlist" } });
  await runTryonJob("r1", w.deps);
  assert.ok(w.log.generate[0].prompt.includes("pose as the model"));

  // An unexpected crash while saving still ends the request, rather than leaving it spinning.
  w = world({
    deps: {
      saveResult: async () => {
        throw new Error("disk full");
      },
    },
  });
  out = await runTryonJob("r1", w.deps);
  assert.strictEqual(out.status, "failed");
  assert.strictEqual(w.log.failed.error_code, "provider_error");

  // --- after the independent review ---
  // The run says which attempt it is, so a late finish cannot overwrite a newer one.
  w = world({ request: { attempt: 3 }, deps: { complete: async (id, fields, attempt) => { w.log.completed = { fields, attempt }; } } });
  await runTryonJob("r1", w.deps);
  assert.strictEqual(w.log.completed.attempt, 3);
  w = world({ request: { attempt: 2 }, deps: { generate: async () => { throw new TryonError("blocked", "refused by provider XYZ"); }, fail: async (id, fields, attempt) => { w.log.failed = { fields, attempt }; } } });
  await runTryonJob("r1", w.deps);
  assert.strictEqual(w.log.failed.attempt, 2);
  // The customer's record carries a fixed sentence; the provider's own words go to the detail only.
  assert.ok(!w.log.failed.fields.error.includes("XYZ"));
  assert.strictEqual(w.log.failed.fields.error_detail, "refused by provider XYZ");

  // The alternative is not started when too little of the run is left.
  let t = 0;
  w = world({
    deps: {
      now: () => t,
      generate: async (input, opts) => {
        w.log.generate.push({ model: input.model, timeoutMs: opts.timeoutMs });
        t += 470000;
        throw new TryonError("provider_error", "slow then down");
      },
    },
  });
  out = await runTryonJob("r1", w.deps);
  assert.deepStrictEqual(w.log.generate.map((g) => g.model), ["gem"]);
  assert.strictEqual(w.log.failed.error_code, "provider_error");
  // And when there is time, the alternative gets only what is left.
  t = 0;
  w = world({
    deps: {
      now: () => t,
      generate: async (input, opts) => {
        w.log.generate.push({ model: input.model, timeoutMs: opts.timeoutMs });
        if (input.model === "gem") {
          t += 420000;
          throw new TryonError("provider_error", "down");
        }
        return { images: [{ base64: "OUT", mimeType: "image/png" }] };
      },
    },
  });
  await runTryonJob("r1", w.deps);
  assert.deepStrictEqual(w.log.generate.map((g) => [g.model, g.timeoutMs]), [["gem", 60000], ["gpt", 40000]]);

  // An admin's test may use a model that is switched off.
  w = world({ request: { kind: "test", model_id: "o" }, deps: { loadConfig: async () => ({ settings: withDefaults({}), models: models.map((m) => (m.model_id === "o" ? Object.assign({}, m, { enabled: false }) : m)), providers }) } });
  out = await runTryonJob("r1", w.deps);
  assert.strictEqual(out.status, "completed");

  console.log("tryon_job tests passed");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
