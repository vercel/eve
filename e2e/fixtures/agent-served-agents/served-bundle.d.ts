declare module "*.generated.json" {
  const bundle: { readonly files: Readonly<Record<string, string>> };
  export default bundle;
}
