const {
  hostOf,
  environmentName,
  webhookUrl,
  isoOrNull,
  shapeEvent,
  selftestEvent,
  signedRequest,
  wrongSignature,
  cleanIds,
  sortOldestFirst,
} = require("./store_valley_diagnostics.js");
const { verifySignature } = require("./store_valley_webhook_order.js");
const diag = require("./store_valley_diagnostics.js");

function assertEqual(actual, expected, label) {
  if (actual !== expected) {
    throw new Error(
      label + ": expected " + JSON.stringify(expected) + " got " + JSON.stringify(actual),
    );
  }
}

const STAGING =
  "https://us-central1-store-valley-websitek-staging.cloudfunctions.net/api/v1";

// --- which Store Valley system ---
assertEqual(hostOf(STAGING), "us-central1-store-valley-websitek-staging.cloudfunctions.net", "host only");
assertEqual(hostOf("not a url"), "", "bad url has no host");
assertEqual(hostOf("https://api.storevalley.example/api/v1?x-api-key=abc"), "api.storevalley.example", "host never carries a key");
assertEqual(environmentName(STAGING, true), "staging", "configured staging");
assertEqual(environmentName(STAGING, false), "staging", "built-in default is staging");
assertEqual(environmentName("https://api.storevalley.example/api/v1", true), "production", "configured non-staging address");
assertEqual(environmentName("https://api.storevalley.example/api/v1", false), "unknown", "non-staging address that was not configured");
assertEqual(environmentName("", true), "unknown", "empty address");
assertEqual(environmentName("garbage", true), "unknown", "unreadable address");
assertEqual(environmentName("https://API-STAGING.example.com", true), "staging", "case-insensitive");

// --- our own receiving address ---
assertEqual(
  webhookUrl({ GCLOUD_PROJECT: "azyaa-0uiv4k" }),
  "https://us-central1-azyaa-0uiv4k.cloudfunctions.net/storeValleyWebhook",
  "default region",
);
assertEqual(
  webhookUrl({ GCP_PROJECT: "p1", FUNCTION_REGION: "europe-west1" }),
  "https://europe-west1-p1.cloudfunctions.net/storeValleyWebhook",
  "explicit region",
);
assertEqual(
  webhookUrl({ FIREBASE_CONFIG: JSON.stringify({ projectId: "p2" }) }),
  "https://us-central1-p2.cloudfunctions.net/storeValleyWebhook",
  "project from FIREBASE_CONFIG",
);
assertEqual(webhookUrl({}), "", "no project, no address");
assertEqual(webhookUrl({ FIREBASE_CONFIG: "{bad" }), "", "bad FIREBASE_CONFIG");

// --- times ---
const at = new Date("2026-09-11T13:17:00.000Z");
assertEqual(isoOrNull({ toDate: () => at }), "2026-09-11T13:17:00.000Z", "timestamp object");
assertEqual(isoOrNull(at), "2026-09-11T13:17:00.000Z", "date");
assertEqual(isoOrNull("2026-09-11T13:17:00.000Z"), "2026-09-11T13:17:00.000Z", "iso string");
assertEqual(isoOrNull({ _seconds: at.getTime() / 1000 }), "2026-09-11T13:17:00.000Z", "plain seconds");
assertEqual(isoOrNull(null), null, "missing");
assertEqual(isoOrNull("nonsense"), null, "unreadable");

// --- one update, as shown ---
const old = shapeEvent("delivery_order_1", {
  event_id: "delivery_order_1",
  event_type: "storevalley.delivery_order.delivered",
  resource_type: "delivery_order",
  received_at: { toDate: () => at },
});
assertEqual(old.event_id, "delivery_order_1", "event id");
assertEqual(old.resource_id, null, "records from before this change have no resource id");
assertEqual(old.status, null, "nor a status");
assertEqual(old.selftest, false, "not a self-test");
assertEqual(old.received_at, "2026-09-11T13:17:00.000Z", "received time");
assertEqual(Object.keys(old).join(","), "event_id,event_type,resource_type,resource_id,status,received_at,selftest", "exact shape");

const detailed = shapeEvent(
  "e2",
  {
    event_type: "storevalley.delivery_order.delivered",
    resource_type: "delivery_order",
    resource_id: "dlv-1",
    status: "delivered",
    otp_status: "verified",
    otp_failed_attempts: 1,
    has_photo: true,
    has_signature: true,
  },
  true,
);
assertEqual(detailed.event_id, "e2", "falls back to the record id");
assertEqual(detailed.otp_status, "verified", "otp outcome");
assertEqual(detailed.otp_failed_attempts, 1, "failed attempts");
assertEqual(detailed.has_photo, true, "photo");
assertEqual(detailed.has_signature, true, "signature");
assertEqual(shapeEvent("s1", { resource_type: "selftest" }).selftest, true, "self-test by type");
assertEqual(shapeEvent("s2", { selftest: true }).selftest, true, "self-test by flag");
assertEqual(shapeEvent("s3", null).received_at, null, "null-safe");

// --- the signed sample is accepted by the real verifier ---
const secret = "whsec_test";
const event = selftestEvent(1764072000000);
assertEqual(event.event_id, "selftest_1764072000000", "self-test id");
assertEqual(event.resource_type, "selftest", "self-test type");
assertEqual(event.event_type, "storevalley.selftest", "self-test event type");
const request = signedRequest(event, secret, 1764072000000);
assertEqual(
  verifySignature(
    request.rawBody,
    request.headers["X-StoreValley-Signature-Timestamp"],
    request.headers["X-StoreValley-Signature"],
    secret,
  ),
  true,
  "signed sample verifies",
);
const bad = wrongSignature(request.headers["X-StoreValley-Signature"]);
assertEqual(bad.length, request.headers["X-StoreValley-Signature"].length, "wrong signature keeps its length");
assertEqual(bad === request.headers["X-StoreValley-Signature"], false, "wrong signature differs");
assertEqual(
  verifySignature(request.rawBody, request.headers["X-StoreValley-Signature-Timestamp"], bad, secret),
  false,
  "wrong signature is rejected",
);
assertEqual(wrongSignature("0abc"), "1abc", "flips a leading 0");
assertEqual(wrongSignature("fabc"), "0abc", "replaces any other first character");

// --- id lists ---
assertEqual(cleanIds([" a ", "a", "", null, 5, "b"]).join(","), "a,b", "trims, drops blanks, non-text and repeats");
assertEqual(cleanIds("a").length, 0, "not a list");
assertEqual(cleanIds(Array.from({ length: 25 }, (_, i) => "id" + i)).length, 10, "at most 10");

// --- order ---
assertEqual(
  sortOldestFirst([
    { event_id: "c", received_at: "2026-09-11T10:00:00.000Z" },
    { event_id: "a", received_at: null },
    { event_id: "b", received_at: "2026-09-10T10:00:00.000Z" },
  ])
    .map((item) => item.event_id)
    .join(","),
  "a,b,c",
  "oldest first, undated first",
);

// Simulated updates: only for a check-page test, only known kinds and statuses.
const sim = diag.simulatedEvent(
  { resource_type: "warehouse_intake_request", status: "pickup_completed", reference: "AZT-1129A-INT", resource_id: "REQ1", delivery_order_id: "DEL1", otp_status: "verified", otp_failed_attempts: 1, photo: true, signature: true },
  1700000000000,
);
assertEqual(sim.ok, true, "a test reference is accepted");
assertEqual(sim.event.simulated, true, "the update says it is simulated");
assertEqual(sim.event.event_id, "simulated_1700000000000_pickup_completed", "simulated id");
assertEqual(sim.event.event_type, "storevalley.warehouse_intake_request.pickup_completed", "event type");
assertEqual(sim.event.external_request_id, "AZT-1129A-INT", "reference travels as the external id");
assertEqual(sim.event.status, "pickup_completed", "status");
assertEqual(sim.event.data.otp_verification.status, "verified", "code check");
assertEqual(sim.event.data.otp_verification.failed_attempts, 1, "wrong attempts");
assertEqual(/simulated/.test(sim.event.data.proof.photo_url), true, "photo is marked simulated");
const simDelivery = diag.simulatedEvent({ resource_type: "delivery_order", status: "delivered", reference: "AZT-1129A-DLV", resource_id: "ORD1" }, 5);
assertEqual(simDelivery.event.client_order_id, "AZT-1129A-DLV", "a delivery carries the reference as client order id");
assertEqual(simDelivery.event.new_status, "delivered", "a delivery carries new_status");
assertEqual("proof" in simDelivery.event.data, false, "no proof unless asked");
assertEqual(diag.simulatedEvent({ resource_type: "delivery_order", status: "delivered", reference: "ORDAZYA1269-RM" }, 5).ok, false, "a real order is refused");
assertEqual(diag.simulatedEvent({ resource_type: "inventory", status: "updated", reference: "AZT-1129A-INT" }, 5).ok, false, "stock cannot be simulated");
assertEqual(diag.simulatedEvent({ resource_type: "pickup_request", status: "anything", reference: "AZT-1129A-DSG" }, 5).ok, false, "an unknown status is refused");
assertEqual(diag.simulatedEvent(null, 5).ok, false, "nothing is refused");
assertEqual(diag.simulatedEvent({ resource_type: "pickup_request", status: "pickup_completed", reference: "AZT-1129A-DSG", otp_failed_attempts: 99 }, 5).event.data.otp_verification.failed_attempts, 5, "wrong attempts are capped");

console.log("store_valley_diagnostics tests passed");
