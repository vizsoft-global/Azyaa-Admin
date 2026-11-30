/**
 * Virtual try-on, the customer path: the callables the app uses and the
 * background work behind them. The rules live in `tryon_generate_ops.js`, the
 * order of one generation in `tryon_job.js`, the providers in
 * `tryon_providers.js`. This file only joins them to the database and storage.
 *
 * Credits: `users/{uid}.user_vto.user_vto_credit_points` is the one ledger.
 * They are taken when a request is made and given back if it fails.
 */
const functions = require("firebase-functions");
const admin = require("firebase-admin");
const crypto = require("crypto");
const ops = require("./tryon_generate_ops.js");
const { runTryonJob } = require("./tryon_job.js");
const { generate, TryonError, sniffMime } = require("./tryon_providers.js");

const REQUESTS = "tryon_requests";
const MAX_IMAGE_BYTES = 12 * 1024 * 1024;
const STUCK_AFTER_MS = 10 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = () => admin.firestore.FieldValue.serverTimestamp();

const refuse = (code, message, grpc) => new functions.https.HttpsError(grpc || "failed-precondition", message, { code });

/** Storage buckets whose download addresses count as "this project's". */
function projectBuckets() {
  const names = new Set();
  try {
    names.add(admin.storage().bucket().name);
  } catch (_) {
    // No default bucket configured: fall through to the project's standard names.
  }
  const project = process.env.GCLOUD_PROJECT || process.env.GCP_PROJECT || "";
  if (project) {
    names.add(project + ".appspot.com");
    names.add(project + ".firebasestorage.app");
  }
  return [...names].filter(Boolean);
}

/** Providers (with keys), models and settings. Only ever used inside the back office. */
async function loadConfig(db) {
  const [providerSnap, modelSnap, settingsSnap] = await Promise.all([db.collection("tryon_providers").get(), db.collection("tryon_models").get(), db.collection("tryon_settings").doc("current").get()]);
  const providers = {};
  providerSnap.forEach((doc) => {
    providers[doc.id] = Object.assign({}, doc.data(), { provider_id: doc.id });
  });
  const models = modelSnap.docs.map((doc) => Object.assign({}, doc.data(), { model_id: doc.id }));
  return { providers, models, settings: ops.withDefaults(settingsSnap.exists ? settingsSnap.data() : {}), seeded: settingsSnap.exists };
}

/** Rewrites the small document the app may read, from the current configuration. */
async function writePublicSettings(db, config) {
  const view = ops.publicSettings(config.settings, config.models, config.providers);
  await db.collection("tryon_settings").doc("public").set(Object.assign({}, view, { updated_at: NOW() }));
  return view;
}

/** Fetches a picture as base64. Refuses anything that is not an image or is too large. */
async function fetchImage(url) {
  let response;
  try {
    response = await fetch(url, { redirect: "follow", signal: AbortSignal.timeout(30000) });
  } catch (err) {
    throw new TryonError("bad_input", "A picture could not be opened.");
  }
  if (!response.ok) throw new TryonError("bad_input", "A picture could not be opened (" + response.status + ").");
  const declared = Number(response.headers.get("content-length") || 0);
  if (declared > MAX_IMAGE_BYTES) throw new TryonError("bad_input", "A picture is too large.");
  const bytes = Buffer.from(await response.arrayBuffer());
  if (!bytes.length || bytes.length > MAX_IMAGE_BYTES) throw new TryonError("bad_input", "A picture is empty or too large.");
  const base64 = bytes.toString("base64");
  const type = String(response.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
  const mimeType = ["image/jpeg", "image/png", "image/webp"].includes(type) ? type : sniffMime(base64, "");
  if (!mimeType) throw new TryonError("bad_input", "A picture is not a JPG, PNG or WebP image.");
  return { base64, mimeType };
}

async function saveResult(uid, requestId, image) {
  const bucket = admin.storage().bucket();
  const path = ops.storagePath(uid, requestId, image.mimeType);
  const token = crypto.randomUUID();
  await bucket.file(path).save(Buffer.from(image.base64, "base64"), { resumable: false, contentType: image.mimeType, metadata: { metadata: { firebaseStorageDownloadTokens: token } } });
  return { path, url: "https://firebasestorage.googleapis.com/v0/b/" + bucket.name + "/o/" + encodeURIComponent(path) + "?alt=media&token=" + token };
}

/** Marks a waiting request as running; null when it was not waiting (another run took it, or it was cancelled). */
async function claim(db, requestId) {
  const ref = db.collection(REQUESTS).doc(requestId);
  return db.runTransaction(async (txn) => {
    const snap = await txn.get(ref);
    const data = snap.exists ? snap.data() : null;
    if (!data || data.status !== ops.STATUS.PENDING || data.source !== "function") return null;
    txn.update(ref, { status: ops.STATUS.PROCESSING, started_at: NOW(), attempt: (Number(data.attempt) || 0) + 1, error: "", error_code: "" });
    return data;
  });
}

/** Writes "failed" and gives back what the request was charged, once. */
async function failAndRefund(db, requestId, fields) {
  const ref = db.collection(REQUESTS).doc(requestId);
  await db.runTransaction(async (txn) => {
    const snap = await txn.get(ref);
    const data = snap.exists ? snap.data() : null;
    if (!data || data.status === ops.STATUS.COMPLETED || data.status === ops.STATUS.FAILED) return;
    const owed = data.credits_refunded === true ? 0 : Number(data.credits_charged) || 0;
    txn.update(ref, Object.assign({}, fields, { status: ops.STATUS.FAILED, finished_at: NOW(), credits_refunded: owed > 0 ? true : data.credits_refunded === true }));
    if (owed > 0 && data.user_id) {
      txn.update(db.collection("users").doc(data.user_id), { "user_vto.user_vto_credit_points": admin.firestore.FieldValue.increment(owed) });
    }
  });
}

function jobDeps(db) {
  return {
    claim: (id) => claim(db, id),
    loadConfig: () => loadConfig(db),
    fetchImage,
    generate,
    saveResult,
    complete: (id, fields) => db.collection(REQUESTS).doc(id).update(Object.assign({}, fields, { status: ops.STATUS.COMPLETED, finished_at: NOW(), error: "", error_code: "" })),
    fail: (id, fields) => failAndRefund(db, id, fields),
    now: () => Date.now(),
  };
}

/**
 * Writes a waiting request, taking its credits in the same transaction.
 * `charge: false` is for wishlist previews and admin tests.
 * Throws an HttpsError for `no_credits` and `in_flight`.
 */
async function createRequest(db, input) {
  const ref = db.collection(REQUESTS).doc();
  const userRef = db.collection("users").doc(input.uid);
  const cost = input.charge ? input.cost : 0;
  const balance = await db.runTransaction(async (txn) => {
    let points = null;
    if (input.charge) {
      const [userSnap, openSnap] = await Promise.all([txn.get(userRef), txn.get(db.collection(REQUESTS).where("user_id", "==", input.uid).where("status", "in", [ops.STATUS.PENDING, ops.STATUS.PROCESSING]))]);
      if (openSnap.docs.some((doc) => (doc.data().kind || ops.KIND.MANUAL) === ops.KIND.MANUAL)) throw refuse("in_flight", "Your last try-on is still being made.");
      if (!userSnap.exists) throw refuse("no_credits", "Your account could not be found.");
      points = Number((userSnap.data().user_vto || {}).user_vto_credit_points) || 0;
      if (points < cost) throw refuse("no_credits", "You do not have enough try-on credits.");
      txn.update(userRef, { "user_vto.user_vto_credit_points": admin.firestore.FieldValue.increment(-cost), "user_vto.user_vto_history": admin.firestore.FieldValue.arrayUnion(ref.id) });
    }
    txn.set(ref, {
      id: ref.id,
      created_at: NOW(),
      user_id: input.uid,
      status: ops.STATUS.PENDING,
      source: "function",
      kind: input.kind,
      product_ref: input.productRef || null,
      product_id: input.productId || "",
      person_image: input.personImage,
      outfit_image: input.outfitImage,
      result: "",
      model_id: input.modelId || "",
      attempt: 0,
      credits_charged: cost,
      credits_refunded: false,
      error: "",
      error_code: "",
      is_test: input.kind === ops.KIND.TEST,
    });
    return points === null ? null : points - cost;
  });
  return { requestId: ref.id, creditsCharged: cost, creditBalance: balance };
}

exports.loadConfig = loadConfig;
exports.writePublicSettings = writePublicSettings;
exports.createRequest = createRequest;
exports.projectBuckets = projectBuckets;
exports.REQUESTS = REQUESTS;

/** The app asks for a try-on. */
exports.tryonCreateRequest = functions.runWith({ timeoutSeconds: 60, memory: "256MB" }).https.onCall(async (data, context) => {
  const uid = context.auth && context.auth.uid;
  if (!uid) throw new functions.https.HttpsError("unauthenticated", "Sign in required.");
  const checked = ops.validateCreateInput(data, uid, projectBuckets());
  if (!checked.ok) throw refuse("bad_input", checked.message, "invalid-argument");
  const db = admin.firestore();
  const config = await loadConfig(db);
  if (!config.settings.enabled) throw refuse("disabled", "Try-on is switched off for now.");
  let picked;
  try {
    picked = ops.pickModel({ settings: config.settings, models: config.models, providers: config.providers });
  } catch (_) {
    throw refuse("no_model", "Try-on is not available right now.");
  }
  const productRef = db.collection("products").doc(checked.value.productRefId);
  const productSnap = await productRef.get();
  const product = productSnap.exists ? productSnap.data() : null;
  if (!product || !ops.tryonAllowedFor(product)) throw refuse("bad_input", "Try-on is not available for this product.", "invalid-argument");
  // The garment picture must be one of the product's own, so the back office never fetches an address a caller made up.
  if (!ops.productPictures(product).includes(checked.value.outfitImage)) throw refuse("bad_input", "That picture does not belong to this product.", "invalid-argument");

  const made = await createRequest(db, {
    uid,
    kind: ops.KIND.MANUAL,
    charge: true,
    cost: ops.creditsFor(picked.model, config.settings),
    productRef,
    productId: String(product.product_id || ""),
    personImage: checked.value.personImage,
    outfitImage: checked.value.outfitImage,
  });
  return { request_id: made.requestId, status: ops.STATUS.PENDING, credits_charged: made.creditsCharged, credit_balance: made.creditBalance };
});

/**
 * Puts a failed request back in the queue. The owner pays for it again (the
 * failure was refunded); a super admin's retry of someone else's request, a
 * wishlist preview and a test are free.
 */
async function retryRequest(db, requestId, caller) {
  const ref = db.collection(REQUESTS).doc(String(requestId || ""));
  const config = await loadConfig(db);
  let cost = 0;
  try {
    cost = ops.creditsFor(ops.pickModel({ settings: config.settings, models: config.models, providers: config.providers }).model, config.settings);
  } catch (_) {
    if (!caller.isAdmin) throw refuse("no_model", "Try-on is not available right now.");
  }
  await db.runTransaction(async (txn) => {
    const snap = await txn.get(ref);
    const data = snap.exists ? snap.data() : null;
    if (!data || data.source !== "function") throw new functions.https.HttpsError("not-found", "That request does not exist.");
    if (data.user_id !== caller.uid && !caller.isAdmin) throw new functions.https.HttpsError("permission-denied", "That is not your request.");
    if (data.status !== ops.STATUS.FAILED) throw refuse("in_flight", "Only a failed request can be tried again.");
    const pays = data.user_id === caller.uid && !caller.isAdmin && (data.kind || ops.KIND.MANUAL) === ops.KIND.MANUAL;
    let charged = 0;
    if (pays) {
      if (!config.settings.enabled) throw refuse("disabled", "Try-on is switched off for now.");
      const userRef = db.collection("users").doc(data.user_id);
      const userSnap = await txn.get(userRef);
      const points = userSnap.exists ? Number((userSnap.data().user_vto || {}).user_vto_credit_points) || 0 : 0;
      if (points < cost) throw refuse("no_credits", "You do not have enough try-on credits.");
      charged = cost;
      if (charged > 0) txn.update(userRef, { "user_vto.user_vto_credit_points": admin.firestore.FieldValue.increment(-charged) });
    }
    txn.update(ref, { status: ops.STATUS.PENDING, error: "", error_code: "", credits_charged: charged, credits_refunded: false, result: "" });
  });
  return { request_id: ref.id, status: ops.STATUS.PENDING };
}
exports.retryRequest = retryRequest;

exports.tryonRetryRequest = functions.runWith({ timeoutSeconds: 60, memory: "256MB" }).https.onCall(async (data, context) => {
  const uid = context.auth && context.auth.uid;
  if (!uid) throw new functions.https.HttpsError("unauthenticated", "Sign in required.");
  return retryRequest(admin.firestore(), data && data.request_id, { uid, isAdmin: false });
});

/** Runs a request the moment it starts waiting (when made, and again when retried). */
exports.onTryonRequestWritten = functions
  .runWith({ timeoutSeconds: 540, memory: "1GB" })
  .firestore.document(REQUESTS + "/{requestId}")
  .onWrite(async (change, context) => {
    const after = change.after.exists ? change.after.data() : null;
    const before = change.before.exists ? change.before.data() : null;
    if (!after || after.source !== "function" || after.status !== ops.STATUS.PENDING) return null;
    if (before && before.status === ops.STATUS.PENDING) return null;
    const out = await runTryonJob(context.params.requestId, jobDeps(admin.firestore()));
    console.log("tryon request", context.params.requestId, out.status, out.code || "");
    return null;
  });

/** A run that died mid-way would leave credits taken and the app waiting for ever. */
exports.sweepStuckTryonRequests = functions
  .runWith({ timeoutSeconds: 120, memory: "256MB" })
  .pubsub.schedule("every 10 minutes")
  .onRun(async () => {
    const db = admin.firestore();
    const snap = await db.collection(REQUESTS).where("status", "==", ops.STATUS.PROCESSING).limit(200).get();
    const cutoff = Date.now() - STUCK_AFTER_MS;
    let ended = 0;
    for (const doc of snap.docs) {
      const started = doc.data().started_at;
      if (started && typeof started.toMillis === "function" && started.toMillis() > cutoff) continue;
      await failAndRefund(db, doc.id, { error: "The request did not finish in time.", error_code: "timeout" });
      ended += 1;
    }
    if (ended) console.log("tryon sweep ended", ended, "stuck requests");
    return null;
  });

/** A product was saved to a wishlist: make a preview, when the customer asked for previews. */
exports.onUserWishlistTryon = functions
  .runWith({ timeoutSeconds: 60, memory: "256MB" })
  .firestore.document("users/{uid}")
  .onUpdate(async (change, context) => {
    const before = change.before.data() || {};
    const after = change.after.data() || {};
    // This record changes often (bag, recently viewed, credits); leave at once unless a product was just saved.
    const added = ops.newWishlistProducts(before, after);
    if (!added.length || after.tryon_auto_preview !== true) return null;

    const uid = context.params.uid;
    const db = admin.firestore();
    const config = await loadConfig(db);
    if (!config.settings.enabled || !config.settings.wishlist_preview_enabled) return null;
    try {
      ops.pickModel({ settings: config.settings, models: config.models, providers: config.providers });
    } catch (_) {
      return null;
    }
    const recentSnap = await db.collection(REQUESTS).where("user_id", "==", uid).where("kind", "==", ops.KIND.WISHLIST).limit(300).get();
    const since = Date.now() - DAY_MS;
    let recentCount = recentSnap.docs.filter((doc) => {
      const at = doc.data().created_at;
      return at && typeof at.toMillis === "function" && at.toMillis() > since;
    }).length;

    for (const productId of added.slice(0, 5)) {
      const productSnap = await db.collection("products").where("product_id", "==", productId).limit(1).get();
      const productDoc = productSnap.empty ? null : productSnap.docs[0];
      const existing = productDoc ? await db.collection(REQUESTS).where("user_id", "==", uid).where("product_ref", "==", productDoc.ref).limit(50).get() : null;
      const decision = ops.wishlistDecision({
        settings: config.settings,
        user: after,
        uid,
        buckets: projectBuckets(),
        product: productDoc ? productDoc.data() : null,
        existingStatuses: existing ? existing.docs.map((doc) => doc.data().status) : [],
        recentCount,
      });
      if (!decision.ok) {
        console.log("tryon wishlist preview skipped", productId, decision.reason);
        continue;
      }
      await createRequest(db, { uid, kind: ops.KIND.WISHLIST, charge: false, productRef: productDoc.ref, productId, personImage: decision.personImage, outfitImage: decision.outfitImage });
      recentCount += 1;
    }
    return null;
  });
