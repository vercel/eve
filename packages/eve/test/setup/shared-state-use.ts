export const SHARED_STATE_USE_FORKS =
  /\bvi\.(?:mock|doMock|resetModules)\(|process\.chdir\(|\b(?:startInProcessHttpServer|createInProcessEvalHarness|runEvalInMemory|startInProcessDev|createInProcessDevelopmentServer|watchAgent)\(|\bcaptureForeignOutput\s*:\s*true\b|\b(?:installInstrumentationRuntime|finalizeInstrumentationProviders)\(/;

export const SHARED_STATE_USE_THREADS =
  /\bvi\.(?:mock|doMock|resetModules|stubEnv)\(|\bstubVercelEnv\(|process\.env(?:\.\w+|\[[^\]]+\])\s*(?:=|\+=)|process\.chdir\(|\b(?:startInProcessHttpServer|createInProcessEvalHarness|runEvalInMemory)\(|\bcaptureForeignOutput\s*:\s*true\b|\b(?:installInstrumentationRuntime|finalizeInstrumentationProviders)\(/;
