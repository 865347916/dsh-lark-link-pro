const fs = require("fs");
const src = fs.readFileSync("src/index.d.ts", "utf8").replace(/\r\n/g, "\n");
fs.writeFileSync("dist/index.d.ts", src);
console.log("copied src/index.d.ts -> dist/index.d.ts (LF)");
