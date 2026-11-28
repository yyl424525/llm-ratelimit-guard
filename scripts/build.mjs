// Build the plugin entry into dist/index.js for packaged (tgz) installs.
// Packaged installs require compiled JavaScript; TS source fallback only
// applies to --link / local source checkouts. Mirrors the monorepo's central
// build-extensions.mjs settings (external packages, node22, ESM).
import esbuild from "esbuild";

await esbuild.build({
    entryPoints: ["index.ts"],
    bundle: true,
    packages: "external",
    platform: "node",
    target: "node22",
    format: "esm",
    outfile: "dist/index.js",
    external: [
        // Host-provided modules are resolved by OpenClaw at runtime
        "openclaw",
        "@mariozechner/*",
    ],
    minifyWhitespace: true,
});
