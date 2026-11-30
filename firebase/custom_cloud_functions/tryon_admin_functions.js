/**
 * Virtual try-on, the admin panel's door: one callable, `tryonAdmin`, with an
 * `action`. Providers, models and settings cannot be read from a browser at
 * all (their database rules refuse everyone), so this is the only way in.
 *
 * An API key goes in through `save_provider` and never comes out: every answer
 * carries only "a key is saved" and its last four characters.
 *
 * Reading needs panel staff with the "tryon" permission, or a super admin.
 * Changing anything needs a super admin.
 */
const functions = require("firebase-functions");
const admin = require("firebase-admin");
const ops = require("./tryon_generate_ops.js");
const { seedProviders, seedModelRows } = require("./tryon_providers.js");
const { requireStaff } = require("./store_valley_staff.js");
const core = require("./tryon_generate_functions.js");

const NOW = () => admin.firestore.FieldValue.serverTimestamp();
const READS = ["get_config", "list_requests", "get_request"];
const bad = (message) => new functions.https.HttpsError("invalid-argument", message);

async function hasTryonPermission(db, roleKey) {
  if (!roleKey) return false;
  const snap = await db.collection("roles").where("role_unique_key", "==", roleKey).limit(1).get();
  const list = snap.empty ? [] : snap.docs[0].data().permissions_list;
  return Array.isArray(list) && (list.includes("tryon") || list.includes("super_admin"));
}

async function configView(db, canEdit) {
  const config = await core.loadConfig(db);
  return {
    providers: Object.values(config.providers).map(ops.providerView).sort((a, b) => a.provider_id.localeCompare(b.provider_id)),
    models: config.models.map(ops.modelView).sort((a, b) => a.sort_order - b.sort_order),
    settings: config.settings,
    public: ops.publicSettings(config.settings, config.models, config.providers),
    can_edit: canEdit,
    seeded: config.seeded,
  };
}

/** After any change: refresh what the app may read, then answer with the new picture. */
async function saved(db) {
  await core.writePublicSettings(db, await core.loadConfig(db));
  return configView(db, true);
}

async function seedDefaults(db, uid) {
  const batch = db.batch();
  const [providerSnap, modelSnap, settingsSnap] = await Promise.all([db.collection("tryon_providers").get(), db.collection("tryon_models").get(), db.collection("tryon_settings").doc("current").get()]);
  const haveProviders = new Set(providerSnap.docs.map((doc) => doc.id));
  for (const provider of seedProviders()) {
    if (!haveProviders.has(provider.provider_id)) batch.set(db.collection("tryon_providers").doc(provider.provider_id), Object.assign({}, provider, { api_key: "", created_at: NOW(), updated_at: NOW() }));
  }
  if (modelSnap.empty) {
    for (const model of seedModelRows()) batch.set(db.collection("tryon_models").doc(model.model_id), Object.assign({}, model, { created_at: NOW(), updated_at: NOW() }));
  }
  if (!settingsSnap.exists) {
    batch.set(db.collection("tryon_settings").doc("current"), Object.assign({}, ops.DEFAULT_SETTINGS, { default_model_id: "nano-banana", fallback_model_id: "chatgpt-image", updated_at: NOW(), updated_by: uid }));
  }
  await batch.commit();
}

async function saveProvider(db, data) {
  const cleaned = ops.cleanProvider(data && data.provider);
  if (!cleaned.ok) throw bad(cleaned.message);
  const id = cleaned.value.provider_id;
  const patch = Object.assign({}, cleaned.value, { kind: ops.PROVIDER_KIND[id], updated_at: NOW() });
  if (data && typeof data.api_key === "string" && data.api_key.trim()) {
    const key = ops.cleanKey(data.api_key);
    if (!key) throw bad("That does not look like an API key. Paste it with no spaces or line breaks.");
    patch.api_key = key;
  }
  await db.collection("tryon_providers").doc(id).set(patch, { merge: true });
}

async function saveModel(db, data) {
  const config = await core.loadConfig(db);
  const cleaned = ops.cleanModel(data && data.model, config.providers);
  if (!cleaned.ok) throw bad(cleaned.message);
  const ref = db.collection("tryon_models").doc(cleaned.value.model_id);
  const exists = (await ref.get()).exists;
  await ref.set(Object.assign({}, cleaned.value, { updated_at: NOW() }, exists ? {} : { created_at: NOW() }), { merge: true });
}

async function testModel(db, data, uid) {
  const personImage = String((data && data.person_image) || "").trim();
  const outfitImage = String((data && data.outfit_image) || "").trim();
  if (!ops.isPublicHttpsUrl(personImage) || !ops.isPublicHttpsUrl(outfitImage)) throw bad("Give two public https picture addresses.");
  const config = await core.loadConfig(db);
  const modelId = String((data && data.model_id) || "").trim();
  if (!config.models.some((model) => model.model_id === modelId)) throw bad("That model no longer exists.");
  const made = await core.createRequest(db, { uid, kind: ops.KIND.TEST, charge: false, modelId, personImage, outfitImage });
  return { request_id: made.requestId };
}

async function listRequests(db, data) {
  const limit = Math.min(100, Math.max(1, Math.trunc(Number(data && data.limit) || 50)));
  const status = String((data && data.status) || "").trim();
  const kind = String((data && data.kind) || "").trim();
  let before = Number(data && data.before) || 0;
  const out = [];
  let exhausted = false;
  // Filtering is done here rather than in the query so no extra database index is needed; a few pages cover any filter.
  for (let page = 0; page < 5 && out.length < limit && !exhausted; page += 1) {
    let query = db.collection(core.REQUESTS).orderBy("created_at", "desc").limit(200);
    if (before) query = query.where("created_at", "<", admin.firestore.Timestamp.fromMillis(before));
    const snap = await query.get();
    exhausted = snap.size < 200;
    for (const doc of snap.docs) {
      const view = ops.requestView(doc.id, doc.data());
      before = view.created_at || before;
      if (doc.data().source !== "function") continue;
      if (status && view.status !== status) continue;
      if (kind && view.kind !== kind) continue;
      out.push(view);
      if (out.length >= limit) {
        exhausted = false;
        break;
      }
    }
  }
  return { requests: out, next_before: exhausted ? null : before || null };
}

exports.tryonAdmin = functions.runWith({ timeoutSeconds: 60, memory: "256MB" }).https.onCall(async (data, context) => {
  const staff = await requireStaff(context, { noDesigner: true });
  const db = admin.firestore();
  const action = String((data && data.action) || "");
  const isSuper = staff.roleKey === "super_admin";

  if (READS.includes(action)) {
    if (!isSuper && !(await hasTryonPermission(db, staff.roleKey))) throw new functions.https.HttpsError("permission-denied", "Your role cannot open try-on.");
  } else if (!isSuper) {
    throw new functions.https.HttpsError("permission-denied", "Only a super admin can change try-on.");
  }

  switch (action) {
    case "get_config":
      return configView(db, isSuper);
    case "get_request": {
      const snap = await db.collection(core.REQUESTS).doc(String((data && data.request_id) || "-")).get();
      if (!snap.exists) throw new functions.https.HttpsError("not-found", "That request does not exist.");
      // The provider's own words about a failure are kept apart from the record the customer can read.
      const log = await db.collection(core.LOGS).doc(snap.id).get();
      return { request: Object.assign(ops.requestView(snap.id, snap.data()), { error_detail: log.exists ? String(log.data().error_detail || "") : "" }) };
    }
    case "list_requests":
      return listRequests(db, data);
    case "seed_defaults":
      await seedDefaults(db, staff.uid);
      return saved(db);
    case "save_provider":
      await saveProvider(db, data);
      return saved(db);
    case "clear_provider_key": {
      const id = String((data && data.provider_id) || "");
      if (!ops.PROVIDER_IDS.includes(id)) throw bad("Unknown provider.");
      await db.collection("tryon_providers").doc(id).set({ api_key: "", updated_at: NOW() }, { merge: true });
      return saved(db);
    }
    case "save_model":
      await saveModel(db, data);
      return saved(db);
    case "delete_model": {
      const id = String((data && data.model_id) || "");
      if (!id || id.includes("/")) throw bad("Unknown model.");
      await db.collection("tryon_models").doc(id).delete();
      return saved(db);
    }
    case "save_settings": {
      const patch = ops.cleanSettings(data && data.settings);
      await db.collection("tryon_settings").doc("current").set(Object.assign({}, patch, { updated_at: NOW(), updated_by: staff.uid }), { merge: true });
      return saved(db);
    }
    case "test_model":
      return testModel(db, data, staff.uid);
    case "retry_request":
      return core.retryRequest(db, data && data.request_id, { uid: staff.uid, isAdmin: true });
    default:
      throw bad("Unknown action.");
  }
});
