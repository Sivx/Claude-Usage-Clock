// Every usage source the widget can show. `id` is used in settings, cache files and the card URL.
module.exports = [
  { id: "claude", name: "Claude", label: "CLAUDE", ...require("./claude") },
  { id: "codex", name: "Codex", label: "CODEX", ...require("./codex") },
  { id: "antigravity", name: "Antigravity", label: "ANTIGRAVITY", ...require("./antigravity") },
];
