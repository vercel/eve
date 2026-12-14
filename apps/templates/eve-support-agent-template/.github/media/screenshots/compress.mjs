// Palette-quantizes a rendered PNG for the README, the same way
// screenshots.mjs saves its images: node compress.mjs <in.png> <out.png>
import sharp from "sharp";

const [input, output] = process.argv.slice(2);
if (!input || !output) {
  console.error("Usage: node compress.mjs <in.png> <out.png>");
  process.exit(1);
}
await sharp(input)
  .resize({ width: 2400, withoutEnlargement: true })
  .png({ palette: true, quality: 90, effort: 10 })
  .toFile(output);
