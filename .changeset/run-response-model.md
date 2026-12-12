---
"eve": minor
---

Record the model that answered each model run as `responseModelId` on `model.settled` and on `runs()` from `eve/events`.

Through the AI Gateway it's the served model, so a run that requested a router model such as `vercel/auto` names the member that answered. Other providers report the AI SDK response model id. `modelId` still names the model the run requested.
