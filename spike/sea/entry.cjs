const fs = require("node:fs");
fs.appendFileSync(require("node:path").join(process.env.APPDATA, "tbmail-mcp", "sea.log"), "sea ok pid=" + process.pid + "\n");
