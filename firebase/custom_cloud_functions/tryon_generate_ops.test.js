const assert = require("assert");
const o = require("./tryon_generate_ops.js");

const providers = { google: { provider_id: "google", kind: "gemini", enabled: true, api_key: "g-key" }, openai: { provider_id: "openai", kind: "openai", enabled: true, api_key: "" } };
const models = [
  { model_id: "b", provider_id: "google", model: "m-b", api_style: "interactions", enabled: true, is_default: true, sort_order: 20, credit_cost: 2, resolutions: ["1K", "2K"], default_resolution: "1K" },
  { model_id: "a", provider_id: "google", model: "m-a", api_style: "interactions", enabled: true, is_default: true, sort_order: 10, credit_cost: 1, resolutions: ["1K"], default_resolution: "1K", prompt_override: "Override." },
  { model_id: "off", provider_id: "google", model: "m-off", api_style: "interactions", enabled: false, sort_order: 1 },
  { model_id: "gpt", provider_id: "openai", model: "m-gpt", api_style: "images_edit", enabled: true, sort_order: 30, resolutions: ["1024x1536"], default_resolution: "1024x1536" },
];
const settings = o.withDefaults({ default_model_id: "", fallback_model_id: "gpt" });
const code = (fn) => {
  try {
    fn();
  } catch (err) {
    return err.code;
  }
  return "no error";
};

// Settings defaults
assert.strictEqual(settings.enabled, true);
assert.strictEqual(settings.wishlist_daily_cap, 5);
assert.strictEqual(settings.wishlist_preview_enabled, true);
assert.ok(settings.prompt.length > 40 && settings.wishlist_prompt.includes("pose"));
assert.strictEqual(o.withDefaults({ enabled: false, wishlist_daily_cap: 0 }).enabled, false);
assert.strictEqual(o.withDefaults({ wishlist_daily_cap: 0 }).wishlist_daily_cap, 0);

// Which model runs: the named one, else the setting, else the default with the lowest sort order, else the first enabled.
assert.strictEqual(o.pickModel({ settings, models, providers, modelId: "b" }).model.model_id, "b");
assert.strictEqual(o.pickModel({ settings: o.withDefaults({ default_model_id: "b" }), models, providers }).model.model_id, "b");
assert.strictEqual(o.pickModel({ settings, models, providers }).model.model_id, "a");
assert.strictEqual(o.pickModel({ settings, models: models.filter((m) => !m.is_default), providers: { openai: Object.assign({}, providers.openai, { api_key: "k" }) } }).model.model_id, "gpt");
assert.strictEqual(o.pickModel({ settings, models, providers }).provider.provider_id, "google");
assert.strictEqual(code(() => o.pickModel({ settings, models: [], providers })), "no_model");
assert.strictEqual(code(() => o.pickModel({ settings, models, providers, modelId: "off" })), "no_model");
assert.strictEqual(code(() => o.pickModel({ settings, models, providers, modelId: "gpt" })), "invalid_key");
assert.strictEqual(code(() => o.pickModel({ settings, models, providers: { google: Object.assign({}, providers.google, { enabled: false }) }, modelId: "a" })), "no_model");

// The alternative model: only when it is usable and different from the one that failed.
assert.strictEqual(o.pickFallback({ settings, models, providers, failedModelId: "a" }), null, "no key for the alternative");
const withKey = { google: providers.google, openai: Object.assign({}, providers.openai, { api_key: "o-key" }) };
assert.strictEqual(o.pickFallback({ settings, models, providers: withKey, failedModelId: "a" }).model.model_id, "gpt");
assert.strictEqual(o.pickFallback({ settings, models, providers: withKey, failedModelId: "gpt" }), null);
assert.strictEqual(o.pickFallback({ settings: o.withDefaults({ max_attempts: 1, fallback_model_id: "gpt" }), models, providers: withKey, failedModelId: "a" }), null);
assert.strictEqual(o.shouldTryFallback("provider_error"), true);
assert.strictEqual(o.shouldTryFallback("invalid_key"), true);
assert.strictEqual(o.shouldTryFallback("blocked"), false);
assert.strictEqual(o.shouldTryFallback("bad_input"), false);

// Size, prompt, credits
assert.strictEqual(o.resolveResolution(models[0], "2K"), "2K");
assert.strictEqual(o.resolveResolution(models[0], "4K"), "1K");
assert.strictEqual(o.resolveResolution(models[3], "1K"), "1024x1536");
assert.strictEqual(o.buildPrompt(settings, models[1], "manual"), "Override.");
assert.strictEqual(o.buildPrompt(settings, models[0], "manual"), settings.prompt);
assert.strictEqual(o.buildPrompt(settings, models[0], "wishlist"), settings.wishlist_prompt);
assert.strictEqual(o.buildPrompt(settings, models[1], "wishlist"), settings.wishlist_prompt, "the pose prompt is not overridden by a model");
assert.strictEqual(o.creditsFor(models[0], settings), 2);
assert.strictEqual(o.creditsFor({ model_id: "x" }, settings), 1);
assert.strictEqual(o.creditsFor({ credit_cost: 0 }, settings), 0);

// What the app may see
assert.deepStrictEqual(o.publicSettings(settings, models, providers), { enabled: true, credit_cost_hint: 1, wishlist_preview_enabled: true });
assert.strictEqual(o.publicSettings(settings, [], providers).enabled, false, "nothing usable means try-on is off for the app");
assert.strictEqual(o.publicSettings(o.withDefaults({ enabled: false }), models, providers).enabled, false);

// Create input
const BUCKETS = ["azyaa-0uiv4k.appspot.com"];
const photo = "https://firebasestorage.googleapis.com/v0/b/azyaa-0uiv4k.appspot.com/o/users%2Fu1%2Fuploads%2F1.jpg?alt=media&token=t";
const good = { person_image: photo, outfit_image: "https://cdn.example/a.jpg", product_ref_id: "p1" };
assert.deepStrictEqual(o.validateCreateInput(good, "u1", BUCKETS), { ok: true, value: { personImage: photo, outfitImage: "https://cdn.example/a.jpg", productRefId: "p1" } });
assert.strictEqual(o.validateCreateInput(Object.assign({}, good, { product_ref_id: "a/b" }), "u1", BUCKETS).ok, false);
assert.strictEqual(o.validateCreateInput(Object.assign({}, good, { outfit_image: "http://cdn.example/a.jpg" }), "u1", BUCKETS).ok, false);
assert.strictEqual(o.validateCreateInput(good, "u2", BUCKETS).ok, false, "someone else's photo");
assert.strictEqual(o.validateCreateInput(Object.assign({}, good, { person_image: "https://evil.example/users%2Fu1%2Fx.jpg" }), "u1", BUCKETS).ok, false);
assert.strictEqual(o.validateCreateInput(Object.assign({}, good, { person_image: photo.replace("azyaa-0uiv4k.appspot.com", "other-project.appspot.com") }), "u1", BUCKETS).ok, false);
assert.strictEqual(o.validateCreateInput(null, "u1", BUCKETS).ok, false);
assert.strictEqual(o.isOwnPhoto(photo.replace("users%2Fu1%2F", "users/u1/"), "u1", BUCKETS), true);
assert.strictEqual(o.isOwnPhoto(photo.replace("users%2Fu1%2F", "users%2Fu1x%2F"), "u1", BUCKETS), false);

// Outside addresses the back office may fetch (an admin's test pictures)
assert.strictEqual(o.isPublicHttpsUrl("https://images.example.com/a.png"), true);
for (const bad of ["http://images.example.com/a.png", "https://localhost/a", "https://127.0.0.1/a", "https://10.1.2.3/a", "https://192.168.1.4/a", "https://169.254.169.254/latest", "https://metadata.google.internal/x", "https://[::1]/a", "https://172.20.0.1/a", "ftp://x/y", "nonsense"]) {
  assert.strictEqual(o.isPublicHttpsUrl(bad), false, bad);
}

// The product's own pictures
const product = { product_info: { gallery_image: ["https://cdn.example/g1.jpg", "", "https://cdn.example/g2.jpg"], feature_image: "https://cdn.example/f.jpg" }, product_authorizer: { is_virtualtryon_status: true } };
assert.deepStrictEqual(o.productPictures(product), ["https://cdn.example/g1.jpg", "https://cdn.example/g2.jpg", "https://cdn.example/f.jpg"]);
assert.strictEqual(o.productPicture(product), "https://cdn.example/g1.jpg");
assert.strictEqual(o.productPicture({ product_info: { feature_image: "https://cdn.example/f.jpg" } }), "https://cdn.example/f.jpg");
assert.strictEqual(o.productPicture({}), "");
assert.strictEqual(o.tryonAllowedFor(product), true);
assert.strictEqual(o.tryonAllowedFor({ product_authorizer: {} }), false);

// Files, keys
assert.strictEqual(o.storagePath("u1", "r1", "image/jpeg"), "users/u1/vto/r1.jpg");
assert.strictEqual(o.storagePath("u1", "r1", "image/png"), "users/u1/vto/r1.png");
assert.strictEqual(o.maskKey("sk-abcdefgh4f2a"), "…4f2a");
assert.strictEqual(o.maskKey(""), "");
assert.strictEqual(o.maskKey("abc"), "…");

// Wishlist: what was newly saved
const before = { user_wishlist_item: [{ wishlist_item_id: "AZY1", entity_type: "product" }] };
const after = { user_wishlist_item: [{ wishlist_item_id: "AZY1", entity_type: "product" }, { wishlist_item_id: "AZY2", entity_type: "product" }, { wishlist_item_id: "D9", entity_type: "designer" }, { wishlist_item_id: "AZY2", entity_type: "product" }] };
assert.deepStrictEqual(o.newWishlistProducts(before, after), ["AZY2"]);
assert.deepStrictEqual(o.newWishlistProducts(after, before), []);
assert.deepStrictEqual(o.newWishlistProducts({}, {}), []);
assert.deepStrictEqual(o.newWishlistProducts(null, { user_wishlist_item: [{ wishlist_item_id: "A" }] }), ["A"], "an entry with no type is a product");

// Wishlist: whether a preview is made
const user = { tryon_auto_preview: true, user_vto_uploaded_images: ["https://x/old.jpg", photo] };
const yes = { settings, user, uid: "u1", buckets: BUCKETS, product, existingStatuses: [], recentCount: 0 };
assert.deepStrictEqual(o.wishlistDecision(yes), { ok: true, personImage: photo, outfitImage: "https://cdn.example/g1.jpg" });
const reason = (change) => o.wishlistDecision(Object.assign({}, yes, change)).reason;
assert.strictEqual(reason({ settings: o.withDefaults({ enabled: false }) }), "disabled");
assert.strictEqual(reason({ settings: o.withDefaults({ wishlist_preview_enabled: false }) }), "disabled");
assert.strictEqual(reason({ user: Object.assign({}, user, { tryon_auto_preview: false }) }), "not_opted_in");
assert.strictEqual(reason({ user: { user_vto_uploaded_images: [photo] } }), "not_opted_in");
assert.strictEqual(reason({ user: { tryon_auto_preview: true, user_vto_uploaded_images: [] } }), "no_photo");
assert.strictEqual(reason({ user: { tryon_auto_preview: true, user_vto_uploaded_images: ["https://elsewhere.example/p.jpg"] } }), "no_photo", "only a photo in the customer's own folder is used");
assert.strictEqual(reason({ product: null }), "no_product");
assert.strictEqual(reason({ product: { product_info: product.product_info, product_authorizer: {} } }), "tryon_off");
assert.strictEqual(reason({ product: { product_authorizer: product.product_authorizer } }), "no_picture");
assert.strictEqual(reason({ existingStatuses: ["completed"] }), "exists");
assert.strictEqual(reason({ existingStatuses: ["pending"] }), "exists");
assert.strictEqual(o.wishlistDecision(Object.assign({}, yes, { existingStatuses: ["failed", "archived"] })).ok, true);
assert.strictEqual(reason({ recentCount: 5 }), "daily_cap");
assert.strictEqual(reason({ settings: o.withDefaults({ wishlist_daily_cap: 0 }) }), "daily_cap");

// What the panel is shown
const ms = (n) => ({ toMillis: () => n });
assert.deepStrictEqual(
  o.requestView("r1", { created_at: ms(5), user_id: "u1", status: "failed", kind: "wishlist", product_id: "AZY2", model_id: "a", model: "m-a", provider_id: "google", attempt: 2, credits_charged: 0, credits_refunded: false, error: "x", error_code: "timeout", duration_ms: 9, result: "", person_image: "p", outfit_image: "o", is_test: false, prompt: "secret prompt" }),
  { id: "r1", created_at: 5, user_id: "u1", status: "failed", kind: "wishlist", product_id: "AZY2", model_id: "a", model: "m-a", provider_id: "google", attempt: 2, credits_charged: 0, credits_refunded: false, error: "x", error_code: "timeout", duration_ms: 9, result: "", person_image: "p", outfit_image: "o", is_test: false },
);
assert.strictEqual(o.requestView("r2", {}).kind, "manual");
assert.deepStrictEqual(o.providerView({ provider_id: "google", label: "G", kind: "gemini", api_key: "sk-secret-9zzz", enabled: true }), { provider_id: "google", label: "G", kind: "gemini", base_url: "", enabled: true, notes: "", has_key: true, key_hint: "…9zzz" });
assert.ok(!JSON.stringify(o.providerView({ api_key: "sk-secret-9zzz" })).includes("secret"));

// What an admin may save
assert.strictEqual(o.cleanModel({ model_id: "Bad Id" }, providers).ok, false);
assert.strictEqual(o.cleanModel({ model_id: "x", label: "X", provider_id: "nope", model: "m", api_style: "interactions" }, providers).ok, false);
assert.strictEqual(o.cleanModel({ model_id: "x", label: "X", provider_id: "google", model: "m", api_style: "images_edit" }, providers).ok, false, "an OpenAI style on a Gemini provider");
const cleaned = o.cleanModel({ model_id: "x", label: " X ", provider_id: "google", model: " m ", api_style: "interactions", resolutions: ["1K", " ", "2K"], default_resolution: "9K", credit_cost: "2", timeout_seconds: 9999, extra: { aspect_ratio: "3:4" }, enabled: true, is_default: false, sort_order: "5", junk: true });
assert.strictEqual(cleaned.ok, false, "providers are needed to check a model");
const ok = o.cleanModel({ model_id: "x", label: " X ", provider_id: "google", model: " m ", api_style: "interactions", resolutions: ["1K", " ", "2K"], default_resolution: "9K", credit_cost: "2", timeout_seconds: 9999, extra: { aspect_ratio: "3:4" }, enabled: true, is_default: false, sort_order: "5", junk: true }, providers);
assert.deepStrictEqual(ok.value, { model_id: "x", label: "X", provider_id: "google", model: "m", api_style: "interactions", resolutions: ["1K", "2K"], default_resolution: "1K", credit_cost: 2, timeout_seconds: 240, prompt_override: "", extra: { aspect_ratio: "3:4" }, enabled: true, is_default: false, sort_order: 5 });
assert.deepStrictEqual(o.cleanSettings({ enabled: false, wishlist_daily_cap: 500, max_attempts: 0, prompt: "  P  ", nonsense: 1 }), { enabled: false, wishlist_daily_cap: 50, max_attempts: 1, prompt: "P" });
assert.deepStrictEqual(o.cleanSettings({ prompt: "   " }), {}, "an empty prompt is not saved");
assert.deepStrictEqual(o.cleanProvider({ provider_id: "google", label: " L ", enabled: false, kind: "openai", api_key: "zzz" }), { ok: true, value: { provider_id: "google", label: "L", enabled: false } });
assert.strictEqual(o.cleanProvider({ provider_id: "other" }).ok, false);
assert.strictEqual(o.cleanKey("  sk-abc\n"), "sk-abc");
assert.strictEqual(o.cleanKey("has space"), "");
assert.strictEqual(o.cleanKey(""), "");

// --- after the independent review ---
// A broken bucket name is refused, not a crash.
assert.strictEqual(o.isOwnPhoto("https://firebasestorage.googleapis.com/v0/b/%E0/o/users%2Fu1%2Fx.jpg", "u1", BUCKETS), false);
// More addresses that point back inside.
for (const bad of ["https://localhost./a", "https://metadata.google.internal./x", "https://100.64.0.1/a", "https://198.18.0.1/a"]) assert.strictEqual(o.isPublicHttpsUrl(bad), false, bad);
// What the back office will fetch: the project's own storage, or a public https address.
assert.strictEqual(o.isFetchable(photo, BUCKETS), true);
assert.strictEqual(o.isFetchable("https://cdn.example/a.jpg", BUCKETS), true);
assert.strictEqual(o.isFetchable("http://cdn.example/a.jpg", BUCKETS), false);
assert.strictEqual(o.isFetchable("https://10.0.0.1/a.jpg", BUCKETS), false);
// A wishlist preview only uses a product picture the back office will fetch.
assert.strictEqual(o.wishlistDecision(Object.assign({}, yes, { product: { product_info: { gallery_image: ["http://cdn.example/g1.jpg"] }, product_authorizer: product.product_authorizer } })).reason, "no_picture");
// One model may not take the whole run: 240 seconds at most.
assert.strictEqual(o.cleanModel({ model_id: "x", label: "X", provider_id: "google", model: "m", api_style: "interactions", timeout_seconds: 9999 }, providers).value.timeout_seconds, 240);
// An admin can test a model before switching it on; customers never get a switched-off one.
assert.strictEqual(o.pickModel({ settings, models, providers, modelId: "off", allowDisabled: true }).model.model_id, "off");
assert.strictEqual(code(() => o.pickModel({ settings, models, providers, modelId: "off" })), "no_model");
// The customer is told a fixed sentence per failure, never the provider's own words.
for (const c of ["invalid_key", "rate_limited", "blocked", "provider_error", "timeout", "no_image", "bad_input", "no_model"]) assert.ok(o.errorSentence(c).length > 10, c);
assert.ok(!/key|provider|quota/i.test(o.errorSentence("invalid_key")));
assert.strictEqual(o.errorSentence("anything-else"), o.errorSentence("provider_error"));
// One preview per wishlist event and product, however often the event is delivered.
assert.strictEqual(o.wishlistRequestId("evt-1", "AZY/2"), "wl_evt-1_AZY_2");
// How long one attempt may run inside a job with a fixed end.
assert.strictEqual(o.attemptTimeoutMs(120, 400000), 120000);
assert.strictEqual(o.attemptTimeoutMs(240, 100000), 80000, "leaves 20 seconds to save the result");
assert.strictEqual(o.attemptTimeoutMs(240, 40000), 0, "too little time left to be worth starting");

console.log("tryon_generate_ops tests passed");
