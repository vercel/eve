import { notFound } from "next/navigation";
import { getBuildPage } from "@/lib/build/data";
import { createIntegrationOgImage } from "@/lib/integrations/og-image";

export const size = {
  width: 1200,
  height: 628,
};
export const contentType = "image/png";

const BuildOpenGraphImage = async ({
  params,
}: {
  params: Promise<{ lang: string; slug: string }>;
}) => {
  const { slug } = await params;
  const page = getBuildPage(slug);

  if (!page) {
    notFound();
  }

  return createIntegrationOgImage(page.channel.integration);
};

export default BuildOpenGraphImage;
