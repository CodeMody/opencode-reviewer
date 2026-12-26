// ---------------------------------------------------------------------------
// Fixture data mirroring a live OpenAI-compatible server's /v1/models shape and
// the OpenCode catalog shape. Tests NEVER talk to a real server — the fake
// server in fetch-models.test.ts binds to 127.0.0.1 only.
// ---------------------------------------------------------------------------

// Server wire shape: id, status.value, reasoning.supported_efforts.
export const SERVER_MODELS = [
  {
    id: "Alpha-7B-Instruct",
    status: { value: "loaded" },
    context_length: 262144,
    reasoning: { supported_efforts: ["medium", "high", "xhigh"] },
  },
  {
    id: "Alpha-7B-Instruct-Ablate",
    status: { value: "unloaded" },
    context_length: 262144,
    reasoning: { supported_efforts: ["medium", "high"] },
  },
  {
    id: "Beta-13B-Chat",
    status: { value: "unloaded" },
    context_length: 262144,
    reasoning: { supported_efforts: ["low", "medium", "high", "max", "xhigh"] },
  },
  {
    id: "Flash-Next",
    status: { value: "unloaded" },
    reasoning: { supported_efforts: ["minimal", "low", "medium", "high", "xhigh", "max"] },
  },
  {
    id: "Flash-Next-Lite",
    status: { value: "unloaded" },
    reasoning: {},
  },
  // On the server but NOT in the OpenCode catalog -> "(not configured)" path.
  {
    id: "Ghost-Model-X",
    status: { value: "unloaded" },
  },
]

// OpenCode catalog shape: id (catalog id), modelID (server wire id), providerID,
// name; reasoning passthroughs for effort tests.
export const CATALOG = [
  { id: "alpha-7b", modelID: "Alpha-7B-Instruct", providerID: "local", name: "Alpha 7B Instruct" },
  {
    id: "alpha-7b-ablate",
    modelID: "Alpha-7B-Instruct-Ablate",
    providerID: "local",
    name: "Alpha 7B Instruct Ablate",
  },
  {
    id: "beta-13b",
    modelID: "Beta-13B-Chat",
    providerID: "local",
    name: "Beta 13B Chat",
  },
  { id: "flash-next", modelID: "Flash-Next", providerID: "local", name: "Flash Next" },
  { id: "flash-next-lite", modelID: "Flash-Next-Lite", providerID: "local", name: "Flash Next Lite" },
  // Different provider: must be filtered out before candidate building.
  { id: "gpt-5", modelID: "gpt-5", providerID: "openai", name: "GPT-5" },
]

// Catalog entries for the effort-resolution tests: exercises the full
// variants[].settings.reasoningEffort -> settings.reasoningEffort ->
// capabilities.reasoning.effort fallback chain.
export const EFFORT_CATALOG_ENTRY = {
  id: "beta-13b",
  modelID: "Beta-13B-Chat",
  providerID: "local",
  name: "Beta 13B Chat",
  variants: [
    { id: "v-low", settings: { reasoningEffort: "low" } },
    { id: "v-high", settings: { reasoningEffort: "high" } },
  ],
  settings: { reasoningEffort: "medium" },
  capabilities: { reasoning: { supported: true, effort: ["max"] } },
}

// The "local"-provider subset of the catalog (mirrors fetchCatalog's filter).
export const LOCAL_CATALOG = CATALOG.filter((m) => m.providerID === "local")
