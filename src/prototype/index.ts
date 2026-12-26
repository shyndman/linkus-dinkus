/**
 * Public barrel for the experimental single-buffer Vercel AI SDK extractor
 * harness subsystem, exposing its buffer, browser, runner, contract, and loop
 * entry points while keeping internal plumbing private.
 */

export { createScriptBuffer } from "./buffer.ts";
export { createCamouBrowser, type PrototypeBrowser } from "./camou-browser.ts";
export { STARTER_BUFFER } from "./contract.ts";
export { runPrototypeHarness } from "./harness.ts";
export { createScriptRunner } from "./runner.ts";
