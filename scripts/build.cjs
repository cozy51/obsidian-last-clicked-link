"use strict";

const { copyFileSync } = require("node:fs");
const { join } = require("node:path");

const root = join(__dirname, "..");
copyFileSync(join(root, "src", "main.js"), join(root, "main.js"));
