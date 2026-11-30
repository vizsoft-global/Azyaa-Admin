/**
 * One try-on generation, start to finish. Everything it touches (database,
 * storage, provider) is passed in, so the order of the steps is tested without
 * any of them.
 *
 * deps:
 *   claim(id)                      the request once it is marked "processing", or null when it was not waiting
 *   loadConfig()                   { settings, models, providers }
 *   fetchImage(url)                { base64, mimeType }
 *   generate(input, { timeoutMs }) from tryon_providers.js
 *   saveResult(uid, id, image)     { url, path }
 *   complete(id, fields, attempt)  writes "completed", only if this attempt is still the one running
 *   fail(id, fields, attempt)      writes "failed" and gives the credits back, under the same condition
 *
 * The job must end inside the function's 540 seconds, so it keeps to 480: an
 * attempt gets what is left, and the alternative model is not started when too
 * little is left.
 *   now()                          milliseconds
 */
const ops = require("./tryon_generate_ops.js");

const JOB_BUDGET_MS = 480000;

const codeOf = (err) => (err && typeof err.code === "string" && err.code) || "provider_error";
const messageOf = (err) => String((err && err.message) || err || "Unknown error").slice(0, 500);

async function runTryonJob(requestId, deps) {
  const request = await deps.claim(requestId);
  if (!request) return { status: "skipped" };
  const started = deps.now();
  const attempt = Number(request.attempt) || 0;
  const used = { model_id: "", provider_id: "", model: "", api_style: "" };
  let attempts = 0;
  const describe = (choice) => Object.assign(used, { model_id: choice.model.model_id, provider_id: choice.provider.provider_id, model: choice.model.model, api_style: choice.model.api_style });

  try {
    const config = await deps.loadConfig();
    const isTest = request.kind === ops.KIND.TEST;
    if (!config.settings.enabled && !isTest) throw new ops.OpsError("no_model", "Try-on is switched off.");
    const first = ops.pickModel({ settings: config.settings, models: config.models, providers: config.providers, modelId: isTest ? request.model_id : "", allowDisabled: isTest });
    describe(first);

    const images = [await deps.fetchImage(request.person_image), await deps.fetchImage(request.outfit_image)];

    const timeFor = (choice) => ops.attemptTimeoutMs(choice.model.timeout_seconds, JOB_BUDGET_MS - (deps.now() - started));
    const run = async (choice) => {
      const timeoutMs = timeFor(choice);
      if (!timeoutMs) throw new ops.OpsError("timeout", "There was not enough time left to ask the provider.");
      attempts += 1;
      describe(choice);
      const out = await deps.generate(
        {
          kind: choice.provider.kind,
          apiStyle: choice.model.api_style,
          baseUrl: choice.provider.base_url,
          apiKey: choice.provider.api_key,
          model: choice.model.model,
          prompt: ops.buildPrompt(config.settings, choice.model, request.kind),
          images,
          resolution: ops.resolveResolution(choice.model, config.settings.resolution),
          extra: choice.model.extra || {},
        },
        { timeoutMs },
      );
      return out.images[0];
    };

    let image;
    try {
      image = await run(first);
    } catch (err) {
      const second = !isTest && ops.shouldTryFallback(codeOf(err)) ? ops.pickFallback({ settings: config.settings, models: config.models, providers: config.providers, failedModelId: first.model.model_id }) : null;
      if (!second || !timeFor(second)) throw err;
      image = await run(second);
    }

    const saved = await deps.saveResult(request.user_id, requestId, image);
    await deps.complete(requestId, Object.assign({}, used, { result: saved.url, result_path: saved.path, mime_type: image.mimeType, duration_ms: deps.now() - started, attempts_made: attempts }), attempt);
    return { status: "completed" };
  } catch (err) {
    // `error` is what the customer reads; `error_detail` (the provider's own words) is filed where only the panel can see it.
    await deps.fail(requestId, Object.assign({}, used, { error: ops.errorSentence(codeOf(err)), error_detail: messageOf(err), error_code: codeOf(err), duration_ms: deps.now() - started, attempts_made: attempts }), attempt);
    return { status: "failed", code: codeOf(err) };
  }
}

module.exports = { runTryonJob };
