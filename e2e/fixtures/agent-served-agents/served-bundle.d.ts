declare module "*.generated.json" {
  const bundle: {
    readonly versions: Readonly<Record<string, Readonly<Record<string, string>>>>;
  };
  export default bundle;
}
