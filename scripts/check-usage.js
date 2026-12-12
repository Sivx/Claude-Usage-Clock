// Print what each provider currently returns: node scripts/check-usage.js [claude|codex|antigravity]
const PROVIDERS = require("../providers");
const only = process.argv[2];
(async () => {
  for (const p of PROVIDERS.filter((p) => !only || p.id === only)) {
    try { console.log(p.name, JSON.stringify(await p.fetchUsage(), null, 2)); }
    catch (e) { console.log(p.name, "error:", e.message); }
  }
})();
