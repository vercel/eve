---
"eve": minor
---

Record the model that answered each model run as `responseModelId` on `model.settled` and on `runs()` from `eve/events`.

Through the AI Gateway it's the slug of the model that served the request, so a run the gateway answered with a fallback model names that model. Other providers report the AI SDK response model id. `modelId` still names the model the run requested. Compaction summary runs record it too.
