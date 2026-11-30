# Virtual try-on on Gemini — build contract (30 Nov 2026)

Builds the approved design `2026-09-29-tryon-provider-registry-design.md`, trimmed
to what the owner asked for on 30 Nov 2026, plus three additions. Where this file
and the September design differ, this file wins.

Owner decisions (30 Nov 2026): Gemini image model ("Nano Banana") is the main
provider, OpenAI image is the alternative; the old try-on server is dropped; API
keys are typed in by a super admin in the admin panel; adding a product to the
wishlist generates a try-on preview in the background; approved to build.
My calls (not yet answered by the owner): wishlist previews are free and capped
at 5 per customer per day; they run only for a customer who switched them on.

## What changed from the September design

- Provider docs checked on 30 Nov 2026. Gemini image generation is the
  Interactions API. Seed models: `gemini-nano-banana-2.1` (default),
  `gemini-3-pro-image`, and OpenAI `gpt-image-2.6-flare` (fallback). Model
  strings stay editable rows, so a rename needs no deploy.
- Adapters built: `interactions`, `generate_content`, `images_edit`. Not built:
  `images_generate` (text only, useless for try-on).
- Admin panel: one new page `tryon-settings` (keys, models, settings, test) and
  one `tryon-requests` (queue). No separate models page.
- `tryon_requests` client writes: create and delete refused; the owner may only
  set `status` to `archived` (the app's delete button). No installed build can
  write there today (no rule exists), so nothing is taken away.
- New: wishlist previews, the customer's switch for them, `kind` on requests.

## Firestore

`tryon_providers/{provider_id}`: `provider_id` (`google` | `openai`), `label`,
`kind` (`gemini` | `openai`), `api_key`, `base_url`, `enabled`, `notes`,
`created_at`, `updated_at`. Never readable by a client.

`tryon_models/{model_id}`: `model_id`, `label`, `provider_id`, `model`,
`api_style` (`interactions` | `generate_content` | `images_edit`),
`resolutions[]`, `default_resolution`, `credit_cost`, `timeout_seconds`,
`prompt_override`, `extra` (map), `enabled`, `is_default`, `sort_order`,
`created_at`, `updated_at`. Never readable by a client.

`tryon_settings/current` (never readable by a client): `enabled`,
`default_model_id`, `fallback_model_id`, `prompt`, `wishlist_prompt`,
`resolution`, `credit_cost_fallback` (1), `max_attempts` (2),
`wishlist_preview_enabled` (true), `wishlist_daily_cap` (5), `updated_at`,
`updated_by`.

`tryon_settings/public` (readable by any signed-in user, written only by the
back office): `enabled`, `credit_cost_hint`, `wishlist_preview_enabled`,
`updated_at`.

`tryon_requests/{id}`: kept `id` (= the document id), `created_at`, `user_id`,
`status`, `product_ref` (reference to `products/<docId>`), `person_image`,
`outfit_image`, `result` (download URL). Added `source` (`"function"`), `kind`
(`manual` | `wishlist` | `test`), `product_id`, `model_id`, `provider_id`,
`model`, `api_style`, `attempt`, `credits_charged`, `credits_refunded`, `error`,
`error_code`, `started_at`, `finished_at`, `duration_ms`, `mime_type`,
`result_path`, `is_test`.
Status: `pending` → `processing` → `completed` | `failed`; `archived` when the
customer deletes it.
`error_code`: `invalid_key`, `rate_limited`, `blocked`, `provider_error`,
`timeout`, `no_image`, `bad_input`, `no_model`.

`users/{uid}`: existing `user_vto.user_vto_credit_points` (the one credit
ledger), `user_vto_uploaded_images[]` (photo URLs, newest last),
`user_wishlist_item[]` (`{wishlist_item_id, entity_type, added_at}`,
`wishlist_item_id` is the product's `product_id`). New top-level boolean
`tryon_auto_preview`: the customer's switch for wishlist previews. Absent or
false means off.

Result files: Storage `users/{uid}/vto/{request_id}.{png|jpg|webp}`.

### Rules

    match /tryon_providers/{doc}  { allow read, write: if false; }
    match /tryon_models/{doc}     { allow read, write: if false; }
    match /tryon_settings/current { allow read, write: if false; }
    match /tryon_settings/public  { allow read: if signedIn(); allow write: if false; }
    match /tryon_requests/{doc} {
      allow read: if signedIn() && resource.data.user_id == request.auth.uid;
      allow update: if signedIn() && resource.data.user_id == request.auth.uid
        && request.resource.data.diff(resource.data).affectedKeys().hasOnly(['status'])
        && request.resource.data.status == 'archived';
      allow create, delete: if false;
    }

So every app query on `tryon_requests` must filter `user_id == <my uid>`.

## Callables (region us-central1)

All errors are `HttpsError`; refusals carry `details.code`.

### `tryonCreateRequest` (customer app)

In: `{ person_image: string (https URL), outfit_image: string (https URL),
product_ref_id: string (products document id) }`.
Out: `{ request_id, status: "pending", credits_charged, credit_balance }`.
Refusals: `unauthenticated`; `invalid-argument` (`bad_input`);
`failed-precondition` with `details.code` one of `disabled` (try-on switched
off), `no_model` (nothing configured), `no_credits`, `in_flight` (this customer
already has a manual request pending or processing).
Reserves the credits in the same transaction that writes the row.

### `tryonRetryRequest` (customer app and panel)

In: `{ request_id }`. Out: `{ request_id, status: "pending" }`.
Only the owner (or a super admin), only when the row is `failed`. Reserves the
credits again (a failed row was refunded); `no_credits` applies.

### `tryonAdmin` (admin panel)

In: `{ action, ... }`. Reads (`get_config`, `list_requests`, `get_request`) need
panel staff with the `tryon` permission or a super admin. Everything else needs
a super admin (`role_unique_key == "super_admin"`).

Shapes:

    Provider = { provider_id, label, kind, base_url, enabled, notes, has_key, key_hint }
    Model    = { model_id, label, provider_id, model, api_style, resolutions,
                 default_resolution, credit_cost, timeout_seconds,
                 prompt_override, extra, enabled, is_default, sort_order }
    Settings = { enabled, default_model_id, fallback_model_id, prompt,
                 wishlist_prompt, resolution, credit_cost_fallback, max_attempts,
                 wishlist_preview_enabled, wishlist_daily_cap }
    Config   = { providers: Provider[], models: Model[], settings: Settings,
                 public: { enabled, credit_cost_hint, wishlist_preview_enabled },
                 can_edit: boolean, seeded: boolean }
    Request  = { id, created_at (ms), user_id, status, kind, product_id,
                 model_id, model, provider_id, attempt, credits_charged,
                 credits_refunded, error, error_code, duration_ms, result,
                 person_image, outfit_image, is_test }

`key_hint` is the last four characters only (`"…4f2a"`), `""` when no key.
The key itself is never returned by any action.

| action | in | out |
|---|---|---|
| `get_config` | — | `Config` |
| `seed_defaults` | — | `Config` (creates the two providers without keys, the three models and the settings, only where missing) |
| `save_provider` | `{ provider: {provider_id, label?, base_url?, enabled?, notes?}, api_key?: string }` | `Config`. `api_key` left out or empty keeps the stored key. |
| `clear_provider_key` | `{ provider_id }` | `Config` |
| `save_model` | `{ model: Model }` | `Config` |
| `delete_model` | `{ model_id }` | `Config` |
| `save_settings` | `{ settings: Partial<Settings> }` | `Config` |
| `test_model` | `{ model_id, person_image, outfit_image }` | `{ request_id }` — a real row owned by the caller, `kind: "test"`, `is_test: true`, no credits |
| `get_request` | `{ request_id }` | `{ request: Request }` |
| `list_requests` | `{ status?: string, kind?: string, limit?: number (≤100, default 50), before?: number (ms) }` | `{ requests: Request[], next_before: number \| null }` newest first |
| `retry_request` | `{ request_id }` | `{ request_id, status }` (no credits for a test row) |

## Background functions

- `onTryonRequestWritten`: `tryon_requests/{id}` onWrite, on a move into
  `pending` with `source == "function"`; runs the job (claim → provider → upload
  → `completed`, or fallback model, or `failed` + refund).
- `sweepStuckTryonRequests`: every 10 minutes; `processing` for over 10 minutes
  becomes `failed` (`timeout`) with a refund.
- `onUserWishlistTryon`: `users/{uid}` onUpdate. For each product newly in
  `user_wishlist_item` (entity_type `product`): if `settings.enabled`,
  `settings.wishlist_preview_enabled`, the user's `tryon_auto_preview == true`,
  the user has a photo (last of `user_vto_uploaded_images`), the product exists,
  has try-on switched on (`product_authorizer.is_virtualtryon_status`) and a
  picture (`product_info.gallery_image[0]`, else `product_info.feature_image`),
  the customer has no `pending`/`processing`/`completed` request for that
  product, and fewer than `wishlist_daily_cap` wishlist requests in the last 24
  hours — it writes a request with `kind: "wishlist"`, `credits_charged: 0`,
  using `wishlist_prompt`. Otherwise it does nothing.

## Prompts (seeded, editable in the panel)

`prompt`: dress the person in the first photo in the garment from the second
photo; keep the person's face, body shape, skin tone, hair and the background;
keep the garment's colour, pattern and cut; photorealistic; one image.
`wishlist_prompt`: the same, but the person stands in the pose of the model in
the garment photo, full body, plain studio background.

## Changes after the independent review (30 Nov 2026)

- The customer may archive a request only when it is `completed` or `failed`
  (archiving a waiting one would lose its credit).
- `error` on a request is a fixed sentence per `error_code`. The provider's own
  words are filed in `tryon_request_logs/{request_id}` (no client access) and
  returned by `tryonAdmin` `get_request` as `error_detail`.
- A job writes `completed` or `failed` only while its own attempt is still the
  one running, so a run that wakes up late cannot undo a refund or a retry.
- The sweep also ends requests left `pending` for ten minutes, with a refund.
- One model's time limit is at most 240 seconds; a job keeps to 480 in all and
  does not start the alternative model with under 50 seconds left.
- Pictures are fetched only from this project's storage or a public https
  address, checked at every redirect, 7 MB each at most.
- A wishlist preview's document id is `wl_<eventId>_<productId>`, so a repeated
  event cannot make two. A customer cannot retry a preview or a test.
- An admin's test may use a model that is switched off.

Known and not solved here (existing rules, owner's decision): any signed-in
client can still write `users/{uid}.user_vto` (so credits can be forged) and
update any product; result pictures under `users/{uid}/` are readable by anyone
with the address. These belong to the next stage of the rules lockdown.
