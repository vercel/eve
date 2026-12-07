# README media sources

Everything needed to regenerate the template README's images and the demo video (`../demo.mp4`). None of it is part of the template's runtime; delete this directory freely in your own copy.

## Dashboard screenshots

`screenshots/` renders the real Store Ops Dashboard (`agent/lib/dashboard.ts`) over a seeded demo store, without running an agent, and writes `dashboard-*.png`, `step-status-*.png`, and `step-takeover-*.png` (light and dark) into `.github/`.

- `seed.mjs` writes the store the screenshots show to a temp file, never to the template's `.eve/`.
- `server.ts` serves `/dashboard` and builds `/dashboard/state` with the template's own adapters (`orders.ts`, `helpdesk.ts`, `policy.ts`), as `agent/channels/home.ts` does. The SUP-1049 transcript is scripted, since there's no live session.
- `screenshots.mjs` seeds, starts the server, captures with Playwright, and palette-quantizes each PNG with sharp.

From the template root, after `pnpm install`:

```sh
cd .github/media/screenshots
npm install --no-package-lock
npx playwright install chromium
npm run screenshots
```

## iMessage images and the demo video

`remotion/` holds the Remotion compositions behind `imessage.png`, `step-imessage-update.png`, `step-imessage-cancel.png`, and `demo.mp4`. They build on the eve kit in [vercel-labs/vercel-remotion-design-skill](https://github.com/vercel-labs/vercel-remotion-design-skill) (`remotion/src/eve-kit/`, on the `eve-kit` branch), so they render from there:

1. Copy `EveSupportIMessage.tsx` and `EveSupportAgent.tsx` into that repo's `remotion/src/examples/`.
2. Register them in `remotion/src/Root.tsx`:

   ```tsx
   import {computeTotalDuration as computeEveSupportAgentDuration, EveSupportAgent} from './examples/EveSupportAgent';
   import {EveSupportIMessage, EveSupportIMessageCrop, STEP_CROP_SIZES, SUPPORT_IMESSAGE_SIZE} from './examples/EveSupportIMessage';

   // Inside RemotionRoot:
   <Composition id="EveSupportAgent" component={EveSupportAgent} durationInFrames={computeEveSupportAgentDuration()} fps={FPS} width={WIDTH} height={HEIGHT} />
   <Still id="EveSupportIMessage" component={EveSupportIMessage} {...SUPPORT_IMESSAGE_SIZE} />
   <Still id="EveSupportIMessageUpdate" component={EveSupportIMessageCrop} defaultProps={{step: 'update' as const}} {...STEP_CROP_SIZES.update} />
   <Still id="EveSupportIMessageCancel" component={EveSupportIMessageCrop} defaultProps={{step: 'cancel' as const}} {...STEP_CROP_SIZES.cancel} />
   ```

3. Render from that repo's `remotion/` directory:

   ```sh
   npx remotion render EveSupportAgent out/demo.mp4 --image-format=png
   npx remotion still EveSupportIMessage out/imessage.png --image-format=png --scale=2
   npx remotion still EveSupportIMessageUpdate out/step-imessage-update.png --image-format=png
   npx remotion still EveSupportIMessageCancel out/step-imessage-cancel.png --image-format=png
   ```

4. Quantize the stills before committing: `node screenshots/compress.mjs <in.png> <out.png>`.

The people, orders, and store (Fieldmade) in every image are the template's fictional demo data.
