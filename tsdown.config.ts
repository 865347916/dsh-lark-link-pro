import { readFileSync } from "node:fs";
import { defineConfig } from "tsdown";
import { dshClientFactoryPlugin, sharedOptions } from "./scripts/dsh-client-factory.mjs";

// 版本号在构建期从 package.json 注入：主文件诊断包与网页端设置页共用 __PKG_VERSION__。
const pkg = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8"));
const define = { __PKG_VERSION__: JSON.stringify(pkg.version) };

// 两份产物都落在 dist/。两段配置都不开 clean —— 否则后跑的会把先跑的产物删掉；
// 清目录交给 scripts/clean-dist.cjs，由 npm run build 先执行。
export default defineConfig([
	{
		entry: ["src/index.ts"],
		format: ["esm"],
		platform: "node",
		target: "node24",
		dts: false,
		clean: false,
		outDir: "dist",
		outExtensions: () => ({ js: ".js" }),
		define
	},
	{
		...sharedOptions,
		clean: false,
		entry: { client: "src/client/index.ts" },
		outDir: "dist",
		define,
		outputOptions: { entryFileNames: "client.js" },
		plugins: [dshClientFactoryPlugin("dsh-lark-link-pro")]
	}
]);
