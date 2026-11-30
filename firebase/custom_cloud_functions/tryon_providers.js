/**
 * Talks to the image providers for virtual try-on. Pure: no admin SDK, and
 * `fetch` is passed in, so the tests never touch the network.
 *
 * Three request styles, chosen per model row so a provider changing its wire
 * format is an edit in the panel, not a deploy:
 *   interactions      Gemini image models (POST /v1beta/interactions)
 *   generate_content  older Gemini image models
 *   images_edit       OpenAI image models (POST /v1/images/edits)
 *
 * The API key is only ever placed in a request header and is scrubbed from
 * every error message before it leaves this file.
 */

const API_STYLES = ["interactions", "generate_content", "images_edit"];
const GEMINI_SIZES = ["512px", "1K", "2K", "4K"];
const DEFAULT_TIMEOUT_MS = 120000;

class TryonError extends Error {
  constructor(code, message, raw) {
    super(message || code);
    this.name = "TryonError";
    this.code = code;
    this.raw = raw;
  }
}

function defaultBaseUrl(kind) {
  return kind === "openai" ? "https://api.openai.com" : "https://generativelanguage.googleapis.com";
}

function defaultApiStyle(kind) {
  return kind === "openai" ? "images_edit" : "interactions";
}

function seedProviders() {
  return [
    { provider_id: "google", label: "Google Gemini", kind: "gemini", base_url: "", enabled: true, notes: "" },
    { provider_id: "openai", label: "OpenAI ChatGPT", kind: "openai", base_url: "", enabled: true, notes: "" },
  ];
}

/** The starter model rows. Model strings were read from the providers' documentation on 30 Nov 2026. */
function seedModelRows() {
  const gemini = { provider_id: "google", api_style: "interactions", resolutions: ["1K", "2K", "4K"], default_resolution: "1K", extra: { aspect_ratio: "3:4" } };
  return [
    Object.assign({ model_id: "nano-banana", label: "Gemini Nano Banana 2.1", model: "gemini-nano-banana-2.1", credit_cost: 1, timeout_seconds: 120, prompt_override: "", enabled: true, is_default: true, sort_order: 10 }, gemini),
    Object.assign({ model_id: "nano-banana-pro", label: "Gemini Nano Banana Pro", model: "gemini-3-pro-image", credit_cost: 2, timeout_seconds: 180, prompt_override: "", enabled: false, is_default: false, sort_order: 20 }, gemini),
    {
      model_id: "chatgpt-image",
      label: "ChatGPT image",
      provider_id: "openai",
      model: "gpt-image-2.6-flare",
      api_style: "images_edit",
      resolutions: ["1024x1024", "1024x1536", "1536x1024"],
      default_resolution: "1024x1536",
      credit_cost: 1,
      timeout_seconds: 180,
      prompt_override: "",
      extra: { quality: "medium" },
      enabled: true,
      is_default: false,
      sort_order: 30,
    },
  ];
}

const trimSlash = (value) => String(value || "").replace(/\/+$/, "");

/** The mime type of an image from its first bytes, for providers that do not say. */
function sniffMime(base64, fallback) {
  const head = String(base64 || "").slice(0, 8);
  if (head.startsWith("/9j/")) return "image/jpeg";
  if (head.startsWith("iVBOR")) return "image/png";
  if (head.startsWith("UklGR")) return "image/webp";
  return fallback || "image/png";
}

const extensionOf = (mimeType) => (mimeType === "image/jpeg" ? "jpg" : mimeType === "image/webp" ? "webp" : "png");

/** `{ url, method, headers, body }` for one generation. Throws on a style this file does not know. */
function buildRequest(input) {
  const style = input.apiStyle;
  const base = trimSlash(input.baseUrl) || defaultBaseUrl(input.kind);
  const extra = input.extra && typeof input.extra === "object" ? input.extra : {};
  const images = Array.isArray(input.images) ? input.images : [];
  const prompt = String(input.prompt || "");

  if (style === "interactions") {
    const format = { type: "image" };
    if (extra.aspect_ratio) format.aspect_ratio = String(extra.aspect_ratio);
    if (GEMINI_SIZES.includes(input.resolution)) format.image_size = input.resolution;
    return {
      url: base + "/v1beta/interactions",
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": input.apiKey },
      body: JSON.stringify({
        model: input.model,
        input: [{ type: "text", text: prompt }].concat(images.map((image) => ({ type: "image", mime_type: image.mimeType, data: image.base64 }))),
        response_format: format,
      }),
    };
  }

  if (style === "generate_content") {
    return {
      url: base + "/v1beta/models/" + encodeURIComponent(input.model) + ":generateContent",
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": input.apiKey },
      body: JSON.stringify({
        contents: [{ parts: [{ text: prompt }].concat(images.map((image) => ({ inline_data: { mime_type: image.mimeType, data: image.base64 } }))) }],
        generationConfig: { responseModalities: ["IMAGE"] },
      }),
    };
  }

  if (style === "images_edit") {
    const form = new FormData();
    form.append("model", String(input.model));
    form.append("prompt", prompt);
    form.append("n", "1");
    if (/^\d+x\d+$/.test(String(input.resolution || ""))) form.append("size", input.resolution);
    if (extra.quality) form.append("quality", String(extra.quality));
    if (extra.input_fidelity) form.append("input_fidelity", String(extra.input_fidelity));
    images.forEach((image, index) => {
      form.append("image[]", new Blob([Buffer.from(image.base64, "base64")], { type: image.mimeType }), "image-" + (index + 1) + "." + extensionOf(image.mimeType));
    });
    // No Content-Type here: fetch writes the multipart boundary itself.
    return { url: base + "/v1/images/edits", method: "POST", headers: { Authorization: "Bearer " + input.apiKey }, body: form };
  }

  throw new TryonError("bad_input", "Unknown request style: " + style);
}

/** `{ images: [{ base64, mimeType }], text }` from a provider's answer. `text` is whatever the model said in words. */
function parseResponse(style, json) {
  const body = json && typeof json === "object" ? json : {};
  const images = [];
  const words = [];

  if (style === "images_edit") {
    const format = body.output_format ? "image/" + (body.output_format === "jpg" ? "jpeg" : body.output_format) : "";
    for (const item of Array.isArray(body.data) ? body.data : []) {
      if (item && item.b64_json) images.push({ base64: item.b64_json, mimeType: format || sniffMime(item.b64_json) });
    }
    return { images, text: "" };
  }

  if (style === "generate_content") {
    for (const candidate of Array.isArray(body.candidates) ? body.candidates : []) {
      for (const part of (candidate && candidate.content && candidate.content.parts) || []) {
        const inline = part.inlineData || part.inline_data;
        if (inline && inline.data) images.push({ base64: inline.data, mimeType: inline.mimeType || inline.mime_type || sniffMime(inline.data) });
        else if (part.text) words.push(part.text);
      }
    }
    return { images, text: words.join(" ").trim() };
  }

  // interactions
  for (const step of Array.isArray(body.steps) ? body.steps : []) {
    if (!step || step.type !== "model_output") continue;
    for (const block of Array.isArray(step.content) ? step.content : []) {
      if (block.type === "image" && block.data) images.push({ base64: block.data, mimeType: block.mime_type || sniffMime(block.data) });
      else if (block.type === "text" && block.text) words.push(block.text);
    }
  }
  return { images, text: words.join(" ").trim() };
}

/** A provider failure as `{ code, message }`, where code is one this system knows. */
function describeError(status, body) {
  const error = body && typeof body === "object" ? body.error || body : null;
  const message = String((error && typeof error === "object" && error.message) || (typeof body === "string" ? body : "") || "The provider answered " + status + ".").slice(0, 500);
  const errorCode = String((error && typeof error === "object" && (error.code || error.status || error.type)) || "").toLowerCase();
  const said = (message + " " + errorCode).toLowerCase();
  let code = "provider_error";
  if (status === 401 || status === 403 || /api key not valid|invalid api key|incorrect api key|invalid_api_key|api_key_invalid/.test(said)) code = "invalid_key";
  else if (status === 429) code = "rate_limited";
  else if (/safety|blocked|moderation|content policy|content_policy|prohibited/.test(said)) code = "blocked";
  else if (status >= 400 && status < 500) code = "bad_input";
  return { code, message };
}

const scrub = (text, key) => (key ? String(text).split(key).join("[key]") : String(text));

/**
 * Runs one generation. Resolves to `{ images, usage, raw }` or rejects with a
 * `TryonError` whose `code` is one of: invalid_key, rate_limited, blocked,
 * bad_input, provider_error, timeout, no_image.
 * `deps`: `{ fetch, timeoutMs }`.
 */
async function generate(input, deps) {
  const doFetch = (deps && deps.fetch) || fetch;
  const timeoutMs = (deps && deps.timeoutMs) || DEFAULT_TIMEOUT_MS;
  if (!input.apiKey) throw new TryonError("invalid_key", "No API key is saved for this provider.");
  const request = buildRequest(input);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let status = 0;
  let text = "";
  try {
    // A redirect is refused: the key header must never follow one to another host.
    const response = await doFetch(request.url, { method: request.method, headers: request.headers, body: request.body, signal: controller.signal, redirect: "error" });
    status = response.status;
    text = await response.text();
    if (!response.ok) {
      let parsed = text;
      try {
        parsed = JSON.parse(text);
      } catch (_) {
        // Not JSON: describe the text as it is.
      }
      const described = describeError(status, parsed);
      throw new TryonError(described.code, scrub(described.message, input.apiKey), scrub(text.slice(0, 2000), input.apiKey));
    }
  } catch (err) {
    if (err instanceof TryonError) throw err;
    if (err && (err.name === "AbortError" || controller.signal.aborted)) throw new TryonError("timeout", "The provider took longer than " + Math.round(timeoutMs / 1000) + " seconds.");
    throw new TryonError("provider_error", scrub("The provider could not be reached: " + ((err && err.message) || err), input.apiKey));
  } finally {
    clearTimeout(timer);
  }

  let json = {};
  try {
    json = JSON.parse(text);
  } catch (_) {
    throw new TryonError("provider_error", "The provider's answer could not be read.");
  }
  const parsed = parseResponse(input.apiStyle, json);
  if (!parsed.images.length) {
    throw new TryonError("no_image", parsed.text ? scrub(parsed.text.slice(0, 500), input.apiKey) : "The provider returned no image.");
  }
  return { images: parsed.images, usage: json.usage || json.usageMetadata || null, raw: null };
}

module.exports = { API_STYLES, GEMINI_SIZES, TryonError, defaultBaseUrl, defaultApiStyle, seedProviders, seedModelRows, sniffMime, extensionOf, buildRequest, parseResponse, describeError, generate };
