import { eveBenchmark, orderedModels } from "@/lib/evals/eve-results";
import { createBenchmarksOgImage } from "@/lib/evals/og-image";

export const size = {
  width: 2400,
  height: 1260,
};
export const contentType = "image/png";

const BenchmarksOpenGraphImage = () => {
  const dataset = eveBenchmark.datasets["deepswe-lean"];
  return createBenchmarksOgImage(dataset ? orderedModels(dataset) : []);
};

export default BenchmarksOpenGraphImage;
