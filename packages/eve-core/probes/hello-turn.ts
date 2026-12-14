import { createCoreSession, memory } from "../src/index.ts";
import {
  assertCoreReferenceHelloResult,
  runCoreReferenceHelloTurn,
} from "../../eve/src/testing/core-reference-turn.ts";

const result = await runCoreReferenceHelloTurn({ createCoreSession, memory });
assertCoreReferenceHelloResult(result);
console.log(result.output);
