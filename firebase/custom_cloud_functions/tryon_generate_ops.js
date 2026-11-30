/**
 * The rules of virtual try-on, with no admin SDK in sight so each one can be
 * tested directly. The wiring that reads and writes the database is in
 * `tryon_generate_functions.js` and `tryon_admin_functions.js`.
 */
const { API_STYLES, defaultApiStyle, extensionOf } = require("./tryon_providers.js");

const STATUS = { PENDING: "pending", PROCESSING: "processing", COMPLETED: "completed", FAILED: "failed", ARCHIVED: "archived" };
const KIND = { MANUAL: "manual", WISHLIST: "wishlist", TEST: "test" };
const PROVIDER_IDS = ["google", "openai"];
const PROVIDER_KIND = { google: "gemini", openai: "openai" };

const KEEP =
  "Keep the person's face, expression, hair, skin tone and body shape exactly as they are. " +
  "Keep the garment's colour, pattern, fabric, length and cut exactly as shown. " +
  "The result must look like a real photograph. Return one image only.";

const DEFAULT_SETTINGS = {
  enabled: true,
  default_model_id: "",
  fallback_model_id: "",
  prompt: "The first image is a photo of a person. The second image shows a garment. Show the same person wearing that garment. Keep the person's own pose and the background of their photo. " + KEEP,
  wishlist_prompt:
    "The first image is a photo of a person. The second image shows a garment, usually worn by a model. Show the person from the first image wearing that garment, standing in the same pose as the model in the second image, full body, on a plain light studio background. " +
    KEEP,
  resolution: "1K",
  credit_cost_fallback: 1,
  max_attempts: 2,
  wishlist_preview_enabled: true,
  wishlist_daily_cap: 5,
};

class OpsError extends Error {
  constructor(code, message) {
    super(message || code);
    this.name = "OpsError";
    this.code = code;
  }
}

const text = (value) => (typeof value === "string" ? value.trim() : "");
const whole = (value, fallback) => {
  const n = Number(value);
  return Number.isFinite(n) ? Math.trunc(n) : fallback;
};
const clamp = (n, low, high) => Math.min(high, Math.max(low, n));

/** Stored settings with every missing field filled in. */
function withDefaults(stored) {
  const s = Object.assign({}, DEFAULT_SETTINGS, stored || {});
  return {
    enabled: s.enabled !== false,
    default_model_id: text(s.default_model_id),
    fallback_model_id: text(s.fallback_model_id),
    prompt: text(s.prompt) || DEFAULT_SETTINGS.prompt,
    wishlist_prompt: text(s.wishlist_prompt) || DEFAULT_SETTINGS.wishlist_prompt,
    resolution: text(s.resolution) || DEFAULT_SETTINGS.resolution,
    credit_cost_fallback: clamp(whole(s.credit_cost_fallback, 1), 0, 100),
    max_attempts: clamp(whole(s.max_attempts, 2), 1, 3),
    wishlist_preview_enabled: s.wishlist_preview_enabled !== false,
    wishlist_daily_cap: clamp(whole(s.wishlist_daily_cap, 5), 0, 50),
  };
}

const bySort = (a, b) => whole(a.sort_order, 0) - whole(b.sort_order, 0);

/** The model row and its provider, checked usable; throws `OpsError` (`no_model` or `invalid_key`). */
function usable(model, providers, allowDisabled) {
  if (!model || (model.enabled !== true && !allowDisabled)) throw new OpsError("no_model", "No try-on model is switched on.");
  const provider = (providers || {})[model.provider_id];
  if (!provider || provider.enabled === false) throw new OpsError("no_model", "The provider of the chosen model is switched off.");
  if (!text(provider.api_key)) throw new OpsError("invalid_key", "No API key is saved for " + (provider.label || model.provider_id) + ".");
  return { model, provider };
}

/**
 * Which model runs a request: the one named, else the one in settings, else
 * the default row with the lowest sort order, else the first enabled row.
 */
function pickModel({ settings, models, providers, modelId, allowDisabled }) {
  const rows = (models || []).slice().sort(bySort);
  const named = text(modelId) || text(settings && settings.default_model_id);
  let model = named ? rows.find((row) => row.model_id === named) : null;
  if (named && !model) throw new OpsError("no_model", "The chosen try-on model no longer exists.");
  if (!model) model = rows.find((row) => row.enabled === true && row.is_default === true) || rows.find((row) => row.enabled === true);
  return usable(model, providers, allowDisabled === true && Boolean(text(modelId)));
}

/** The alternative model to try after a failure, or null when there is none worth trying. */
function pickFallback({ settings, models, providers, failedModelId }) {
  const id = text(settings && settings.fallback_model_id);
  if (!id || id === failedModelId || (settings && settings.max_attempts < 2)) return null;
  try {
    return usable((models || []).find((row) => row.model_id === id), providers);
  } catch (_) {
    return null;
  }
}

/** A different model cannot fix a refused photo or a bad request; anything else is worth a second try. */
function shouldTryFallback(code) {
  return code !== "blocked" && code !== "bad_input";
}

/** The size sent to the provider: the requested one when this model offers it, else the model's own. */
function resolveResolution(model, requested) {
  const offered = Array.isArray(model && model.resolutions) ? model.resolutions : [];
  if (requested && offered.includes(requested)) return requested;
  return text(model && model.default_resolution) || offered[0] || "";
}

/** A wishlist preview always uses the pose prompt; otherwise a model's own prompt wins over the general one. */
function buildPrompt(settings, model, kind) {
  if (kind === KIND.WISHLIST) return settings.wishlist_prompt;
  return text(model && model.prompt_override) || settings.prompt;
}

function creditsFor(model, settings) {
  const cost = Number(model && model.credit_cost);
  return Number.isFinite(cost) && cost >= 0 ? Math.trunc(cost) : settings.credit_cost_fallback;
}

/** What the customer app may read: nothing about prompts, models or keys. */
function publicSettings(settings, models, providers) {
  let picked = null;
  try {
    picked = pickModel({ settings, models, providers });
  } catch (_) {
    picked = null;
  }
  return {
    enabled: settings.enabled && picked !== null,
    credit_cost_hint: picked ? creditsFor(picked.model, settings) : settings.credit_cost_fallback,
    wishlist_preview_enabled: settings.wishlist_preview_enabled,
  };
}

/** A download address of a file in this project's storage, inside that customer's own folder. */
function isOwnPhoto(url, uid, buckets) {
  let parsed;
  try {
    parsed = new URL(String(url));
  } catch (_) {
    return false;
  }
  if (parsed.protocol !== "https:" || parsed.hostname !== "firebasestorage.googleapis.com" || !uid) return false;
  const match = /^\/v0\/b\/([^/]+)\/o\/(.+)$/.exec(parsed.pathname);
  if (!match) return false;
  let path;
  try {
    if (!(buckets || []).includes(decodeURIComponent(match[1]))) return false;
    path = decodeURIComponent(match[2]);
  } catch (_) {
    return false;
  }
  return path.startsWith("users/" + uid + "/") && !path.includes("..");
}

/** An https address that does not point back into a private network. Used for an admin's test pictures. */
function isPublicHttpsUrl(url) {
  let parsed;
  try {
    parsed = new URL(String(url));
  } catch (_) {
    return false;
  }
  if (parsed.protocol !== "https:") return false;
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  if (!host || host === "localhost" || host.endsWith(".localhost") || host.endsWith(".internal") || host.endsWith(".local")) return false;
  if (host.includes(":")) return false; // a bare IPv6 address
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    if (a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || (a === 198 && (b === 18 || b === 19)) || a >= 224) return false;
  }
  return host.includes(".");
}

/** A file in one of this project's storage buckets, by its download address. */
function isProjectStorageUrl(url, buckets) {
  try {
    const parsed = new URL(String(url));
    const match = /^\/v0\/b\/([^/]+)\/o\/.+$/.exec(parsed.pathname);
    return parsed.protocol === "https:" && parsed.hostname === "firebasestorage.googleapis.com" && Boolean(match) && (buckets || []).includes(decodeURIComponent(match[1]));
  } catch (_) {
    return false;
  }
}

/** An address the back office is willing to fetch a picture from. */
function isFetchable(url, buckets) {
  return isProjectStorageUrl(url, buckets) || isPublicHttpsUrl(url);
}

const SENTENCES = {
  invalid_key: "Try-on is not available right now. Please try again later.",
  no_model: "Try-on is not available right now. Please try again later.",
  provider_error: "Try-on is not available right now. Please try again later.",
  rate_limited: "Try-on is busy right now. Please try again in a few minutes.",
  timeout: "This took too long. Please try again.",
  blocked: "This photo could not be used. Please try another photo.",
  no_image: "No picture could be made from this photo. Please try another photo.",
  bad_input: "A picture could not be opened. Please upload your photo again.",
};

/** What a failed request says on the record the customer can read. The provider's own words are kept elsewhere. */
function errorSentence(code) {
  return SENTENCES[code] || SENTENCES.provider_error;
}

/** The document id of a wishlist preview: one per event and product, so a repeated event cannot make two. */
function wishlistRequestId(eventId, productId) {
  return "wl_" + String(eventId).replace(/[^A-Za-z0-9_-]/g, "_") + "_" + String(productId).replace(/[^A-Za-z0-9_-]/g, "_");
}

/**
 * How long one provider attempt may run: the model's own limit, cut to what is
 * left of the job minus 20 seconds to save the result. 0 means "do not start".
 */
function attemptTimeoutMs(timeoutSeconds, remainingMs) {
  const allowed = Math.min((Number(timeoutSeconds) || 120) * 1000, remainingMs - 20000);
  return allowed >= 30000 ? allowed : 0;
}

/** Checks what the app sent to `tryonCreateRequest`. */
function validateCreateInput(data, uid, buckets) {
  const input = data && typeof data === "object" ? data : {};
  const personImage = text(input.person_image);
  const outfitImage = text(input.outfit_image);
  const productRefId = text(input.product_ref_id);
  if (!productRefId || productRefId.includes("/")) return { ok: false, message: "The product is missing." };
  if (!isOwnPhoto(personImage, uid, buckets)) return { ok: false, message: "Upload your photo again." };
  if (!/^https:\/\//.test(outfitImage)) return { ok: false, message: "The product picture is missing." };
  return { ok: true, value: { personImage, outfitImage, productRefId } };
}

const info = (product) => (product && typeof product.product_info === "object" && product.product_info) || {};

/** Every picture a product has, gallery first. */
function productPictures(product) {
  const gallery = Array.isArray(info(product).gallery_image) ? info(product).gallery_image : [];
  return [...new Set(gallery.concat([info(product).feature_image]).map(text).filter(Boolean))];
}

const productPicture = (product) => productPictures(product)[0] || "";

/** The per-product "Virtual try-on" switch in the admin panel. */
function tryonAllowedFor(product) {
  return Boolean(product && product.product_authorizer && product.product_authorizer.is_virtualtryon_status === true);
}

const storagePath = (uid, requestId, mimeType) => "users/" + uid + "/vto/" + requestId + "." + extensionOf(mimeType);

/** The last four characters of a key, for "ends in"; never more. */
function maskKey(key) {
  const value = text(key);
  if (!value) return "";
  return value.length >= 12 ? "…" + value.slice(-4) : "…";
}

const wishlistIds = (user) =>
  (Array.isArray(user && user.user_wishlist_item) ? user.user_wishlist_item : [])
    .filter((item) => item && (!item.entity_type || item.entity_type === "product"))
    .map((item) => text(item.wishlist_item_id))
    .filter(Boolean);

/** Product ids that are in the wishlist now and were not before. */
function newWishlistProducts(before, after) {
  const had = new Set(wishlistIds(before));
  return [...new Set(wishlistIds(after))].filter((id) => !had.has(id));
}

/**
 * Whether saving a product makes a preview. `existingStatuses` are the statuses
 * of this customer's requests for the product; `recentCount` is how many
 * wishlist previews they got in the last 24 hours.
 */
function wishlistDecision({ settings, user, uid, buckets, product, existingStatuses, recentCount }) {
  if (!settings.enabled || !settings.wishlist_preview_enabled) return { ok: false, reason: "disabled" };
  if (!user || user.tryon_auto_preview !== true) return { ok: false, reason: "not_opted_in" };
  const photos = (Array.isArray(user.user_vto_uploaded_images) ? user.user_vto_uploaded_images : []).map(text).filter((url) => isOwnPhoto(url, uid, buckets));
  if (!photos.length) return { ok: false, reason: "no_photo" };
  if (!product) return { ok: false, reason: "no_product" };
  if (!tryonAllowedFor(product)) return { ok: false, reason: "tryon_off" };
  const outfitImage = productPicture(product);
  if (!outfitImage || !isFetchable(outfitImage, buckets)) return { ok: false, reason: "no_picture" };
  if ((existingStatuses || []).some((status) => [STATUS.PENDING, STATUS.PROCESSING, STATUS.COMPLETED].includes(status))) return { ok: false, reason: "exists" };
  if ((recentCount || 0) >= settings.wishlist_daily_cap) return { ok: false, reason: "daily_cap" };
  return { ok: true, personImage: photos[photos.length - 1], outfitImage };
}

const millis = (value) => (value && typeof value.toMillis === "function" ? value.toMillis() : typeof value === "number" ? value : null);

/** A request as the admin panel sees it. The prompt and the provider's raw answer stay behind. */
function requestView(id, data) {
  const d = data || {};
  return {
    id,
    created_at: millis(d.created_at),
    user_id: text(d.user_id),
    status: text(d.status),
    kind: text(d.kind) || KIND.MANUAL,
    product_id: text(d.product_id),
    model_id: text(d.model_id),
    model: text(d.model),
    provider_id: text(d.provider_id),
    attempt: whole(d.attempt, 0),
    credits_charged: whole(d.credits_charged, 0),
    credits_refunded: d.credits_refunded === true,
    error: text(d.error),
    error_code: text(d.error_code),
    duration_ms: whole(d.duration_ms, 0),
    result: text(d.result),
    person_image: text(d.person_image),
    outfit_image: text(d.outfit_image),
    is_test: d.is_test === true,
  };
}

/** A provider as the admin panel sees it: whether a key is saved and its last four characters, never the key. */
function providerView(data) {
  const d = data || {};
  return {
    provider_id: text(d.provider_id),
    label: text(d.label),
    kind: text(d.kind),
    base_url: text(d.base_url),
    enabled: d.enabled !== false,
    notes: text(d.notes),
    has_key: Boolean(text(d.api_key)),
    key_hint: maskKey(d.api_key),
  };
}

function modelView(data) {
  const d = data || {};
  return {
    model_id: text(d.model_id),
    label: text(d.label),
    provider_id: text(d.provider_id),
    model: text(d.model),
    api_style: text(d.api_style),
    resolutions: Array.isArray(d.resolutions) ? d.resolutions.map(text).filter(Boolean) : [],
    default_resolution: text(d.default_resolution),
    credit_cost: whole(d.credit_cost, 1),
    timeout_seconds: whole(d.timeout_seconds, 120),
    prompt_override: text(d.prompt_override),
    extra: d.extra && typeof d.extra === "object" && !Array.isArray(d.extra) ? d.extra : {},
    enabled: d.enabled === true,
    is_default: d.is_default === true,
    sort_order: whole(d.sort_order, 0),
  };
}

const STYLES_OF = { gemini: ["interactions", "generate_content"], openai: ["images_edit"] };

/** A model row an admin wants to save, tidied; `{ ok: false, message }` when it cannot be saved. */
function cleanModel(input, providers) {
  const view = modelView(input);
  if (!/^[a-z0-9][a-z0-9-]{0,39}$/.test(view.model_id)) return { ok: false, message: "The model id may hold small letters, digits and dashes only." };
  if (!view.label) return { ok: false, message: "Give the model a name." };
  if (!view.model) return { ok: false, message: "Enter the provider's model string." };
  const provider = (providers || {})[view.provider_id];
  if (!provider) return { ok: false, message: "Choose the provider." };
  if (!view.api_style) view.api_style = defaultApiStyle(provider.kind);
  if (!API_STYLES.includes(view.api_style) || !(STYLES_OF[provider.kind] || []).includes(view.api_style)) return { ok: false, message: "That request style does not belong to this provider." };
  if (!view.resolutions.includes(view.default_resolution)) view.default_resolution = view.resolutions[0] || "";
  view.credit_cost = clamp(view.credit_cost, 0, 100);
  view.timeout_seconds = clamp(view.timeout_seconds, 10, 240);
  return { ok: true, value: view };
}

/** Only the settings an admin sent, each one tidied. An empty prompt is ignored rather than saved. */
function cleanSettings(input) {
  const s = input && typeof input === "object" ? input : {};
  const out = {};
  for (const key of ["enabled", "wishlist_preview_enabled"]) if (typeof s[key] === "boolean") out[key] = s[key];
  for (const key of ["default_model_id", "fallback_model_id", "resolution"]) if (typeof s[key] === "string") out[key] = s[key].trim();
  for (const key of ["prompt", "wishlist_prompt"]) if (text(s[key])) out[key] = text(s[key]).slice(0, 4000);
  if (s.credit_cost_fallback !== undefined) out.credit_cost_fallback = clamp(whole(s.credit_cost_fallback, 1), 0, 100);
  if (s.max_attempts !== undefined) out.max_attempts = clamp(whole(s.max_attempts, 2), 1, 3);
  if (s.wishlist_daily_cap !== undefined) out.wishlist_daily_cap = clamp(whole(s.wishlist_daily_cap, 5), 0, 50);
  return out;
}

/** The provider fields an admin may change. The kind and the key are never taken from here. */
function cleanProvider(input) {
  const p = input && typeof input === "object" ? input : {};
  const id = text(p.provider_id);
  if (!PROVIDER_IDS.includes(id)) return { ok: false, message: "Unknown provider." };
  const value = { provider_id: id };
  if (typeof p.label === "string" && p.label.trim()) value.label = p.label.trim().slice(0, 80);
  if (typeof p.base_url === "string") {
    const url = p.base_url.trim();
    if (url && !isPublicHttpsUrl(url)) return { ok: false, message: "The address must be a public https address." };
    value.base_url = url;
  }
  if (typeof p.enabled === "boolean") value.enabled = p.enabled;
  if (typeof p.notes === "string") value.notes = p.notes.trim().slice(0, 500);
  return { ok: true, value };
}

/** A pasted key with the outer spaces removed; "" when it cannot be a key. */
function cleanKey(value) {
  const key = text(value);
  return key && key.length <= 400 && !/\s/.test(key) ? key : "";
}

module.exports = {
  STATUS,
  KIND,
  PROVIDER_IDS,
  PROVIDER_KIND,
  DEFAULT_SETTINGS,
  OpsError,
  withDefaults,
  pickModel,
  pickFallback,
  shouldTryFallback,
  resolveResolution,
  buildPrompt,
  creditsFor,
  publicSettings,
  isOwnPhoto,
  isPublicHttpsUrl,
  isProjectStorageUrl,
  isFetchable,
  errorSentence,
  wishlistRequestId,
  attemptTimeoutMs,
  validateCreateInput,
  productPictures,
  productPicture,
  tryonAllowedFor,
  storagePath,
  maskKey,
  newWishlistProducts,
  wishlistDecision,
  requestView,
  providerView,
  modelView,
  cleanModel,
  cleanSettings,
  cleanProvider,
  cleanKey,
};
