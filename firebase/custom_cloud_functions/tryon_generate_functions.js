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
// Two pictures travel as base64 in one request to the provider, so each is kept well under its limit.
const MAX_IMAGE_BYTES = 7 * 1024 * 1024;
const LOGS = "tryon_request_logs";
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

/**
 * Fetches a picture as base64. Only from this project's storage or a public
 * https address, checked again at every redirect; refuses anything that is not
 * an image or is too large, and stops reading once it is.
 */
async function fetchImage(url) {
  const buckets = projectBuckets();
  let response;
  let address = String(url || "");
  try {
    for (let hop = 0; ; hop += 1) {
      if (!ops.isFetchable(address, buckets)) throw new TryonError("bad_input", "A picture's address is not allowed.");
      response = await fetch(address, { redirect: "manual", signal: AbortSignal.timeout(30000) });
      if (response.status < 300 || response.status >= 400) break;
      const next = response.headers.get("location");
      if (!next || hop >= 3) throw new TryonError("bad_input", "A picture could not be opened.");
      address = new URL(next, address).toString();
    }
  } catch (err) {
    if (err instanceof TryonError) throw err;
    throw new TryonError("bad_input", "A picture could not be opened.");
  }
  if (!response.ok) throw new TryonError("bad_input", "A picture could not be opened (" + response.status + ").");
  const declared = Number(response.headers.get("content-length") || 0);
  if (declared > MAX_IMAGE_BYTES) throw new TryonError("bad_input", "A picture is too large.");
  const chunks = [];
  let size = 0;
  try {
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > MAX_IMAGE_BYTES) throw new TryonError("bad_input", "A picture is too large.");
      chunks.push(Buffer.from(chunk));
    }
  } catch (err) {
    if (err instanceof TryonError) throw err;
    throw new TryonError("bad_input", "A picture could not be opened.");
  }
  const bytes = Buffer.concat(chunks);
  if (!bytes.length) throw new TryonError("bad_input", "A picture is empty.");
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
    const attempt = (Number(data.attempt) || 0) + 1;
    txn.update(ref, { status: ops.STATUS.PROCESSING, started_at: NOW(), attempt, error: "", error_code: "" });
    return Object.assign({}, data, { attempt });
  });
}

/**
 * True when the run that claimed `attempt` is still the one in charge of the
 * request. A run that was cut off and wakes up late (after the sweep ended its
 * request, or after a retry started a newer attempt) must change nothing.
 */
const stillOurs = (data, attempt) => attempt === undefined || (data.status === ops.STATUS.PROCESSING && (Number(data.attempt) || 0) === attempt);

/**
 * Writes "failed" and gives back what the request was charged, once. With an
 * `attempt` (a job's own failure) it acts only while that attempt is running;
 * without one (the sweep) it acts on any request that has not finished.
 * The provider's own words go to a log only the panel can read.
 */
async function failAndRefund(db, requestId, fields, attempt) {
  const ref = db.collection(REQUESTS).doc(requestId);
  const { error_detail: detail, ...shown } = fields;
  const wrote = await db.runTransaction(async (txn) => {
    const snap = await txn.get(ref);
    const data = snap.exists ? snap.data() : null;
    if (!data || [ops.STATUS.COMPLETED, ops.STATUS.FAILED, ops.STATUS.ARCHIVED].includes(data.status) || !stillOurs(data, attempt)) return false;
    const owed = data.credits_refunded === true ? 0 : Number(data.credits_charged) || 0;
    // A customer whose account was removed has nowhere to take the credits back to.
    const userRef = owed > 0 && data.user_id ? db.collection("users").doc(data.user_id) : null;
    const userExists = userRef ? (await txn.get(userRef)).exists : false;
    txn.update(ref, Object.assign({}, shown, { status: ops.STATUS.FAILED, finished_at: NOW(), credits_refunded: userExists ? true : data.credits_refunded === true }));
    if (userExists) txn.update(userRef, { "user_vto.user_vto_credit_points": admin.firestore.FieldValue.increment(owed) });
    return true;
  });
  if (wrote && detail) {
    await db.collection(LOGS).doc(requestId).set({ error_detail: String(detail).slice(0, 1000), error_code: shown.error_code || "", at: NOW() }, { merge: true }).catch(() => null);
  }
}

/** Writes "completed", only while the attempt that made the picture is still the one running. */
async function completeIfOurs(db, requestId, fields, attempt) {
  const ref = db.collection(REQUESTS).doc(requestId);
  await db.runTransaction(async (txn) => {
    const snap = await txn.get(ref);
    const data = snap.exists ? snap.data() : null;
    if (!data || !stillOurs(data, attempt) || data.status !== ops.STATUS.PROCESSING) return;
    txn.update(ref, Object.assign({}, fields, { status: ops.STATUS.COMPLETED, finished_at: NOW(), error: "", error_code: "" }));
  });
}

function jobDeps(db) {
  return {
    claim: (id) => claim(db, id),
    loadConfig: () => loadConfig(db),
    fetchImage,
    generate,
    saveResult,
    complete: (id, fields, attempt) => completeIfOurs(db, id, fields, attempt),
    fail: (id, fields, attempt) => failAndRefund(db, id, fields, attempt),
    now: () => Date.now(),
  };
}

/**
 * Writes a waiting request, taking its credits in the same transaction.
 * `charge: false` is for wishlist previews and admin tests.
 * Throws an HttpsError for `no_credits` and `in_flight`.
 */
async function createRequest(db, input) {
  // A given id (wishlist previews) makes the write fail if that request already exists.
  const ref = input.docId ? db.collection(REQUESTS).doc(input.docId) : db.collection(REQUESTS).doc();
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
    txn.create(ref, {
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
exports.LOGS = LOGS;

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
    // Previews and tests are free, so only the panel may run them again.
    if (!caller.isAdmin && (data.kind || ops.KIND.MANUAL) !== ops.KIND.MANUAL) throw new functions.https.HttpsError("permission-denied", "This request cannot be tried again.");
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
    // "processing" is a run that died; "pending" is one that never started (a lost event). Both hold the customer's credit.
    const [running, waiting] = await Promise.all([
      db.collection(REQUESTS).where("status", "==", ops.STATUS.PROCESSING).limit(200).get(),
      db.collection(REQUESTS).where("status", "==", ops.STATUS.PENDING).limit(200).get(),
    ]);
    const cutoff = Date.now() - STUCK_AFTER_MS;
    const at = (value) => (value && typeof value.toMillis === "function" ? value.toMillis() : 0);
    let ended = 0;
    for (const doc of running.docs.concat(waiting.docs)) {
      const data = doc.data();
      if (data.source !== "function") continue;
      const since = data.status === ops.STATUS.PROCESSING ? at(data.started_at) : at(data.created_at);
      if (since > cutoff) continue;
      try {
        await failAndRefund(db, doc.id, { error: ops.errorSentence("timeout"), error_code: "timeout" });
        ended += 1;
      } catch (err) {
        // One bad record must not stop the rest from being ended.
        console.error("tryon sweep could not end", doc.id, (err && err.message) || err);
      }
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
    // The last day's requests of this customer, newest first (served by the index the app's history already uses).
    const since = admin.firestore.Timestamp.fromMillis(Date.now() - DAY_MS);
    const recentSnap = await db.collection(REQUESTS).where("user_id", "==", uid).where("created_at", ">", since).orderBy("created_at", "desc").limit(300).get();
    let recentCount = recentSnap.docs.filter((doc) => doc.data().kind === ops.KIND.WISHLIST).length;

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
      try {
        await createRequest(db, { uid, docId: ops.wishlistRequestId(context.eventId, productId), kind: ops.KIND.WISHLIST, charge: false, productRef: productDoc.ref, productId, personImage: decision.personImage, outfitImage: decision.outfitImage });
        recentCount += 1;
      } catch (err) {
        // The same event delivered twice: the preview is already on its way.
        if (!(err && (err.code === 6 || /already exists/i.test(String(err.message))))) throw err;
      }
    }
    return null;
  });
