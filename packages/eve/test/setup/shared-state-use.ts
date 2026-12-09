export const SHARED_STATE_USE_FORKS =
  /\bvi\.(?:mock|doMock|resetModules)\(|process\.chdir\(|\bstartInProcessHttpServer\(|\bcaptureForeignOutput\s*:\s*true\b|\b(?:installInstrumentationRuntime|finalizeInstrumentationProviders)\(/;

export const SHARED_STATE_USE_THREADS =
  /\bvi\.(?:mock|doMock|resetModules|stubEnv)\(|process\.env(?:\.\w+|\[[^\]]+\])\s*(?:=|\+=)|process\.chdir\(|\bstartInProcessHttpServer\(|\bcaptureForeignOutput\s*:\s*true\b|\b(?:installInstrumentationRuntime|finalizeInstrumentationProviders)\(/;
