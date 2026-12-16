export const inventoryOpenApiSpec = {
  openapi: "3.0.3",
  info: { title: "Inventory API", version: "1.0.0" },
  paths: {
    "/stock/{sku}": {
      get: {
        operationId: "getStock",
        parameters: [
          {
            name: "sku",
            in: "path",
            required: true,
            schema: { type: "string" },
          },
        ],
        responses: { "200": { description: "Current stock" } },
      },
    },
    "/stock/{sku}/reserve": {
      post: {
        operationId: "reserveStock",
        parameters: [
          {
            name: "sku",
            in: "path",
            required: true,
            schema: { type: "string" },
          },
        ],
        responses: { "200": { description: "Reservation result" } },
      },
    },
  },
};
