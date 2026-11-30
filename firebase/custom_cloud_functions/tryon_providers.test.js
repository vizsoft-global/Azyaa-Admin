const assert = require("assert");
const p = require("./tryon_providers.js");

const person = { base64: "/9j/AAAA", mimeType: "image/jpeg" };
const outfit = { base64: "iVBORw0KGgo", mimeType: "image/png" };
const base = { apiKey: "KEY-SECRET-1234", prompt: "Dress the person.", images: [person, outfit], resolution: "1K", extra: {} };

async function main() {
  // Defaults
  assert.strictEqual(p.defaultBaseUrl("gemini"), "https://generativelanguage.googleapis.com");
  assert.strictEqual(p.defaultBaseUrl("openai"), "https://api.openai.com");
  assert.strictEqual(p.defaultApiStyle("gemini"), "interactions");
  assert.strictEqual(p.defaultApiStyle("openai"), "images_edit");
  const seeds = p.seedModelRows();
  assert.deepStrictEqual(seeds.map((m) => m.model), ["gemini-nano-banana-2.1", "gemini-3-pro-image", "gpt-image-2.6-flare"]);
  assert.strictEqual(seeds.filter((m) => m.is_default).length, 1);
  assert.deepStrictEqual(p.seedProviders().map((x) => [x.provider_id, x.kind]), [["google", "gemini"], ["openai", "openai"]]);

  // Gemini interactions: text first, then every image; the key travels in a header only.
  const inter = p.buildRequest(Object.assign({}, base, { apiStyle: "interactions", baseUrl: "", kind: "gemini", model: "gemini-nano-banana-2.1", extra: { aspect_ratio: "3:4" } }));
  assert.strictEqual(inter.url, "https://generativelanguage.googleapis.com/v1beta/interactions");
  assert.strictEqual(inter.headers["x-goog-api-key"], "KEY-SECRET-1234");
  assert.ok(!inter.url.includes("KEY-SECRET"));
  assert.deepStrictEqual(JSON.parse(inter.body), {
    model: "gemini-nano-banana-2.1",
    input: [
      { type: "text", text: "Dress the person." },
      { type: "image", mime_type: "image/jpeg", data: "/9j/AAAA" },
      { type: "image", mime_type: "image/png", data: "iVBORw0KGgo" },
    ],
    response_format: { type: "image", aspect_ratio: "3:4", image_size: "1K" },
  });
  // A size the provider does not know is left out rather than sent.
  const noSize = JSON.parse(p.buildRequest(Object.assign({}, base, { apiStyle: "interactions", kind: "gemini", model: "m", resolution: "1024x1536" })).body);
  assert.deepStrictEqual(noSize.response_format, { type: "image" });

  // Gemini generateContent (older models).
  const gen = p.buildRequest(Object.assign({}, base, { apiStyle: "generate_content", kind: "gemini", baseUrl: "https://proxy.example/", model: "gemini-2.5-flash-image" }));
  assert.strictEqual(gen.url, "https://proxy.example/v1beta/models/gemini-2.5-flash-image:generateContent");
  const genBody = JSON.parse(gen.body);
  assert.deepStrictEqual(genBody.contents[0].parts[0], { text: "Dress the person." });
  assert.deepStrictEqual(genBody.contents[0].parts[2], { inline_data: { mime_type: "image/png", data: "iVBORw0KGgo" } });
  assert.deepStrictEqual(genBody.generationConfig.responseModalities, ["IMAGE"]);

  // OpenAI image edit: multipart, one image[] per picture.
  const edit = p.buildRequest(Object.assign({}, base, { apiStyle: "images_edit", kind: "openai", model: "gpt-image-2.6-flare", resolution: "1024x1536", extra: { quality: "medium" } }));
  assert.strictEqual(edit.url, "https://api.openai.com/v1/images/edits");
  assert.strictEqual(edit.headers.Authorization, "Bearer KEY-SECRET-1234");
  assert.ok(edit.body instanceof FormData);
  assert.strictEqual(edit.body.get("model"), "gpt-image-2.6-flare");
  assert.strictEqual(edit.body.get("prompt"), "Dress the person.");
  assert.strictEqual(edit.body.get("n"), "1");
  assert.strictEqual(edit.body.get("size"), "1024x1536");
  assert.strictEqual(edit.body.get("quality"), "medium");
  const sent = edit.body.getAll("image[]");
  assert.strictEqual(sent.length, 2);
  assert.strictEqual(sent[0].type, "image/jpeg");
  assert.strictEqual(sent[1].type, "image/png");
  // "1K" is not an OpenAI size, so none is sent.
  assert.strictEqual(p.buildRequest(Object.assign({}, base, { apiStyle: "images_edit", kind: "openai", model: "m" })).body.get("size"), null);

  assert.throws(() => p.buildRequest(Object.assign({}, base, { apiStyle: "nope", kind: "gemini", model: "m" })), /style/);

  // Reading the answers.
  assert.deepStrictEqual(
    p.parseResponse("interactions", { steps: [{ type: "thought" }, { type: "model_output", content: [{ type: "text", text: "Here." }, { type: "image", data: "iVBORw0KGgoX", mime_type: "image/png" }] }] }),
    { images: [{ base64: "iVBORw0KGgoX", mimeType: "image/png" }], text: "Here." },
  );
  // No mime type given: read from the first bytes.
  assert.strictEqual(p.parseResponse("interactions", { steps: [{ type: "model_output", content: [{ type: "image", data: "/9j/4AAQ" }] }] }).images[0].mimeType, "image/jpeg");
  assert.strictEqual(p.parseResponse("generate_content", { candidates: [{ content: { parts: [{ inlineData: { data: "UklGRabc", mimeType: "" } }] } }] }).images[0].mimeType, "image/webp");
  assert.deepStrictEqual(p.parseResponse("images_edit", { data: [{ b64_json: "iVBORw0KGgoY" }], output_format: "png" }).images, [{ base64: "iVBORw0KGgoY", mimeType: "image/png" }]);
  assert.deepStrictEqual(p.parseResponse("interactions", { steps: [{ type: "model_output", content: [{ type: "text", text: "I cannot do that." }] }] }), { images: [], text: "I cannot do that." });

  // Naming the failure.
  assert.strictEqual(p.describeError(401, { error: { message: "bad key" } }).code, "invalid_key");
  assert.strictEqual(p.describeError(403, {}).code, "invalid_key");
  assert.strictEqual(p.describeError(400, { error: { message: "API key not valid. Please pass a valid API key." } }).code, "invalid_key");
  assert.strictEqual(p.describeError(429, {}).code, "rate_limited");
  assert.strictEqual(p.describeError(400, { error: { message: "Request blocked by safety system" } }).code, "blocked");
  assert.strictEqual(p.describeError(400, { error: { code: "moderation_blocked", message: "x" } }).code, "blocked");
  assert.strictEqual(p.describeError(400, { error: { message: "Unknown parameter" } }).code, "bad_input");
  assert.strictEqual(p.describeError(503, "upstream down").code, "provider_error");
  assert.strictEqual(p.describeError(400, { error: { message: "Unknown parameter" } }).message, "Unknown parameter");

  // generate(): success, a refusal in words, an HTTP failure, a timeout. The key never appears in an error.
  const ok = await p.generate(Object.assign({}, base, { apiStyle: "interactions", kind: "gemini", model: "m" }), {
    fetch: async (url, init) => {
      assert.strictEqual(init.method, "POST");
      return { ok: true, status: 200, text: async () => JSON.stringify({ steps: [{ type: "model_output", content: [{ type: "image", data: "iVBORw0KGgoZ" }] }], usage: { total_tokens: 9 } }) };
    },
  });
  assert.strictEqual(ok.images[0].base64, "iVBORw0KGgoZ");
  assert.deepStrictEqual(ok.usage, { total_tokens: 9 });

  const fail = async (fetch, opts) => {
    try {
      await p.generate(Object.assign({}, base, { apiStyle: "interactions", kind: "gemini", model: "m" }), Object.assign({ fetch }, opts));
    } catch (err) {
      return err;
    }
    throw new Error("expected a failure");
  };
  const words = await fail(async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ steps: [{ type: "model_output", content: [{ type: "text", text: "I can't edit photos of people." }] }] }) }));
  assert.strictEqual(words.code, "no_image");
  assert.ok(words.message.includes("can't edit"));
  const http = await fail(async () => ({ ok: false, status: 401, text: async () => JSON.stringify({ error: { message: "Invalid key KEY-SECRET-1234" } }) }));
  assert.strictEqual(http.code, "invalid_key");
  assert.ok(!http.message.includes("KEY-SECRET-1234"), "the key is removed from messages");
  const slow = await fail((url, init) => new Promise((resolve, reject) => init.signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })))), { timeoutMs: 20 });
  assert.strictEqual(slow.code, "timeout");
  const down = await fail(async () => {
    throw new Error("socket hang up");
  });
  assert.strictEqual(down.code, "provider_error");
  const noKey = await fail(async () => ({ ok: true, status: 200, text: async () => "{}" }), {});
  assert.strictEqual(noKey.code, "no_image");
  try {
    await p.generate(Object.assign({}, base, { apiKey: "", apiStyle: "interactions", kind: "gemini", model: "m" }), { fetch: async () => ({}) });
    throw new Error("expected a failure");
  } catch (err) {
    assert.strictEqual(err.code, "invalid_key");
  }

  console.log("tryon_providers tests passed");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
